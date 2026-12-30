// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Without a patient's consent the consent app reaches only what finding the patient needs: a targeted lookup of their demographics.

import { getAllSecurityLabelsConcept } from '@max-health-inc/fhir-smart/valuesets/ValueSet-AllSecurityLabels'
import { literalReferenceTarget } from '@proxy-smart/guards'
import { getProxySmartTaskTypeVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ProxySmartTaskTypeVS'
import type { ConsentConfig, ConsentDecision } from './types'
import { operationOutcome } from '../fhir-operation-outcome'
import { isRecord } from '../type-guards'

/** Search parameters that would let a demographics search test the chart behind it. */
const CHART_PROBES = ['_has', '_filter', '_query', '_list']

export function isConsentApp(config: ConsentConfig, clientId: string): boolean {
  return !!config.appClientId && config.appClientId === clientId
}

/** An exemption an administrator chose for a client; the consent app is held to its own rule instead. */
export function isExemptClient(config: ConsentConfig, clientId: string): boolean {
  return config.exemptClients.includes(clientId) && !isConsentApp(config, clientId)
}

/** Whether a consent app read is answered record by record, so the patient's demographics stay in. */
export function consentAppReads(config: ConsentConfig, clientId: string, resourceType: string | null): boolean {
  return isConsentApp(config, clientId) && (resourceType === null || resourceType === 'Patient')
}

export const DEMOGRAPHICS_REASON = 'The consent app looked the patient up by their identifying details, which needs no consent'

/** Settles each record of a read: a Patient stays in for the demographics screen; the rest as the patient's consents decide them. */
export function withDemographics(
  consentDecision?: (resource: unknown, base: string) => Promise<ConsentDecision>,
): (resource: unknown, base: string) => Promise<ConsentDecision> {
  return async (resource, base) => {
    if (isRecord(resource) && resource.resourceType === 'Patient') return 'permit'
    return consentDecision ? consentDecision(resource, base) : 'deny'
  }
}

/** The most patients who have not consented that one lookup answers with; more, and it answers with none. */
export const PATIENT_LOOKUP_LIMIT = 10
const MRN_TYPE = { system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }
const SUBSETTED = getAllSecurityLabelsConcept('SUBSETTED')
const NAME_PARAMS = ['name', 'family', 'given']
const EXACT_DATE = /^(eq)?\d{4}-\d{2}-\d{2}$/
const NARROW_THE_LOOKUP = 'Several patients match. Search by their name with their date of birth, or by their MRN, to find the one you mean.'
const LOOK_UP_FIRST = 'Find the patient by their name with their date of birth, or by their MRN, and ask them for access before opening their record.'

/** `targeted` names one patient: an exact identifier, or a name with an exact birth date. */
export type PatientLookup = 'targeted' | 'browse'

export function patientLookupOf(params: URLSearchParams): PatientLookup {
  const single = (name: string): string | undefined => {
    const values = params.getAll(name)
    return values.length === 1 && values[0] && !values[0].includes(',') ? values[0] : undefined
  }
  if (single('identifier')) return 'targeted'
  const named = NAME_PARAMS.some((name) => single(name) ?? single(`${name}:exact`))
  const born = single('birthdate')
  return named && born !== undefined && EXACT_DATE.test(born) ? 'targeted' : 'browse'
}

function isMrn(identifier: unknown): boolean {
  return isRecord(identifier) && isRecord(identifier.type) && Array.isArray(identifier.type.coding)
    && identifier.type.coding.some((coding) => isRecord(coding) && coding.system === MRN_TYPE.system && coding.code === MRN_TYPE.code)
}

const pick = (value: unknown, keys: readonly string[]): Record<string, unknown> =>
  (isRecord(value) ? Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) : {})

/** What a lookup shows of a patient who has not consented: name, birth date, gender and MRN, marked as a subset. */
export function demographicsOf(patient: Record<string, unknown>): Record<string, unknown> {
  const names = Array.isArray(patient.name) ? patient.name.map((name) => pick(name, ['use', 'text', 'family', 'given', 'prefix', 'suffix'])) : []
  const mrns = Array.isArray(patient.identifier) ? patient.identifier.filter(isMrn).map((identifier) => pick(identifier, ['type', 'system', 'value'])) : []
  return {
    resourceType: 'Patient',
    id: patient.id,
    meta: { tag: [{ system: SUBSETTED.system, code: SUBSETTED.code, display: SUBSETTED.display }] },
    ...(names.length > 0 && { name: names }),
    ...pick(patient, ['birthDate', 'gender']),
    ...(mrns.length > 0 && { identifier: mrns }),
  }
}

export interface DemographicsScreen {
  lookup: PatientLookup
  /** Whether the caller may see only the demographics of this patient: no consent, and not their own record. */
  unconsented: (patient: Record<string, unknown>) => Promise<boolean>
  /** Whether the caller filed an access request for this patient, which makes a read of them by id a lookup. */
  requested: (patientId: string) => Promise<boolean>
  shown: (patientId: string) => void
}

export interface DemographicsAnswer {
  status: number
  body: unknown
}

/** How a practitioner's access request to a patient is coded, as the consent app files it. */
export const ACCESS_REQUEST_TASK = getProxySmartTaskTypeVSConcept('access-request')

/** Whether a record is an access request the caller (a local `Type/id`) filed: a Task coded so, with them as requester. */
export function isOwnAccessRequest(resource: unknown, caller: string, serverUrl: string): boolean {
  if (!isRecord(resource) || resource.resourceType !== 'Task' || !isRecord(resource.code) || !Array.isArray(resource.code.coding)) return false
  const coded = resource.code.coding.some((coding) => isRecord(coding) && coding.system === ACCESS_REQUEST_TASK.system && coding.code === ACCESS_REQUEST_TASK.code)
  const requester = isRecord(resource.requester) && typeof resource.requester.reference === 'string'
    ? literalReferenceTarget(resource.requester.reference, serverUrl)
    : null
  return coded && requester !== null && requester.local && `${requester.type}/${requester.id}` === caller
}

const patientIdOf = (resource: unknown): string | undefined =>
  (isRecord(resource) && resource.resourceType === 'Patient' && typeof resource.id === 'string' ? resource.id : undefined)

/** The Patients an answer holds, as one resource or as a Bundle's entries. */
export function patientsIn(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body)) return []
  if (body.resourceType === 'Patient') return patientIdOf(body) ? [body] : []
  const entries: unknown[] = body.resourceType === 'Bundle' && Array.isArray(body.entry) ? body.entry : []
  return entries.flatMap((entry) => (isRecord(entry) && isRecord(entry.resource) && patientIdOf(entry.resource) ? [entry.resource] : []))
}

const hasNextPage = (bundle: Record<string, unknown>): boolean =>
  Array.isArray(bundle.link) && bundle.link.some((link) => isRecord(link) && link.relation === 'next')

/**
 * The consent app's answer with every patient who has not consented trimmed to their demographics when the request
 * looked them up, and left out otherwise; more of them than a lookup may answer with are all left out.
 */
export async function confineDemographics(answer: DemographicsAnswer, screen: DemographicsScreen): Promise<DemographicsAnswer> {
  const { body } = answer
  if (answer.status >= 300 || !isRecord(body)) return answer
  if (body.resourceType === 'Patient') {
    const id = patientIdOf(body)
    if (!id || !await screen.unconsented(body)) return answer
    if (!await screen.requested(id)) return { status: 403, body: { error: 'consent_denied', message: LOOK_UP_FIRST } }
    screen.shown(id)
    return { status: answer.status, body: demographicsOf(body) }
  }
  if (body.resourceType !== 'Bundle' || !Array.isArray(body.entry)) return answer
  const entries: unknown[] = body.entry
  const unconsented = new Set<number>()
  for (const [index, entry] of entries.entries()) {
    const resource = isRecord(entry) ? entry.resource : undefined
    if (patientIdOf(resource) && isRecord(resource) && await screen.unconsented(resource)) unconsented.add(index)
  }
  if (unconsented.size === 0) return answer
  const targeted = screen.lookup === 'targeted'
  const listed = targeted && unconsented.size <= PATIENT_LOOKUP_LIMIT && !hasNextPage(body)
  const kept = entries.flatMap((entry, index) => {
    if (!unconsented.has(index) || !isRecord(entry)) return [entry]
    if (!listed) return []
    const id = patientIdOf(entry.resource)
    if (id) screen.shown(id)
    return [{ ...entry, resource: isRecord(entry.resource) ? demographicsOf(entry.resource) : entry.resource }]
  })
  const hint = targeted && !listed ? [{ resource: operationOutcome('too-costly', NARROW_THE_LOOKUP, { severity: 'information' }), search: { mode: 'outcome' } }] : []
  const { total: _total, ...rest } = body
  return { status: answer.status, body: { ...rest, entry: [...kept, ...hint] } }
}

/** The search parameters of a consent app read that would probe the chart behind the demographics it may list. */
export function chartProbes(config: ConsentConfig, clientId: string, paramNames: readonly string[]): string[] {
  if (!isConsentApp(config, clientId)) return []
  return paramNames.filter((name) => CHART_PROBES.some((probe) => name === probe || name.startsWith(`${probe}:`)))
}
