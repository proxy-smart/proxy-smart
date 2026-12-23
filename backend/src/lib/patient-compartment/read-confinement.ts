// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Reads, searches and operations under a patient-confined grant stay inside that patient's compartment.

import { parseFhirPath } from '../fhir-capabilities'
import { INCLUDE_PARAM_RE, formParams, queryParams } from '../fhir-request-type'
import { parseJson } from '../type-guards'
import { literalReferenceTarget } from '@proxy-smart/guards'
import { logger } from '../logger'
import { refusal, upstreamUnverifiable, type QueryDecision } from '../access-decision'
import type { AccessControlContext, AccessControlResult } from '../smart-access-control'
import type { AnswerConfinement } from './answer-confinement'
import { PATIENT_COMPARTMENT, PATIENT_LINKED, compartmentSearchParam, confinedBySecurityContext, patientCompartmentVerdict } from './definition'
import { compartmentPatientId, outsideCompartment } from './enforcement'
import { lookupStored } from './stored-resource'

const OWN_RECORD_ONLY = 'You can only access your own patient record'
const OWNERSHIP_UNVERIFIABLE = 'Failed to validate resource ownership on upstream FHIR server'

const GRAPHQL = 'graphql'
const SHAPING_PARAMS: ReadonlySet<string> = new Set(['_elements', '_summary'])
const SUBJECT_PARAMS: ReadonlySet<string> = new Set(['patient', 'subject'])
const REVERSE_CHAIN_RE = /(?:^|[.:])_has:([A-Za-z]+)/g

const paramPair = ([name, value]: [string, string]): string => `${name}=${encodeURIComponent(value).replaceAll('%2F', '/')}`

function withParam(queryString: string, param: [string, string]): string {
  return `${queryString}${queryString ? '&' : '?'}${paramPair(param)}`
}

/** Why the request reaches beyond any one patient's compartment; null when it can be confined. */
function unconfinableRead(resourcePath: string, method: string, patientId: string): string | null {
  const path = parseFhirPath(resourcePath, method)
  const resourceType = path.resourceType
  if (!resourceType) {
    return resourcePath === 'metadata' ? null : 'A request at the server base spans every resource type, so it cannot be confined to one patient.'
  }
  const [first, second] = resourcePath.split('/')
  if (first === 'Patient' && second && !/^[$_]/.test(second) && second !== patientId) return OWN_RECORD_ONLY
  if (confinedBySecurityContext(resourceType)) {
    const plainRead = path.isInstance && !path.isHistory && !path.isOperation && !path.compartmentType
    return plainRead ? null : `${resourceType} has no search parameter that confines it to one patient, so only a read by id can be checked.`
  }
  if (path.operationName === GRAPHQL) return 'A GraphQL answer cannot be checked against one patient.'
  if (!compartmentSearchParam(resourceType, patientId) || path.hasSearchSemantics || path.isInstance) return null
  if (path.isHistory) return `The history of every ${resourceType} spans patients, so it cannot be confined to one patient.`
  if (path.isOperation) return `$${path.operationName} on ${resourceType} spans patients, so it cannot be confined to one patient.`
  return null
}

const baseName = (name: string): string => name.split(':')[0] ?? name

function reachesBeyond(resourcePath: string, method: string, params: URLSearchParams): boolean {
  const { resourceType } = parseFhirPath(resourcePath, method)
  if (!resourceType || confinedBySecurityContext(resourceType)) return false
  return !PATIENT_COMPARTMENT.has(resourceType) || [...params.keys()].some((name) => INCLUDE_PARAM_RE.test(name))
}

function reverseChainRefusal(params: URLSearchParams, narrowed: boolean): string | null {
  for (const name of params.keys()) {
    for (const { index, 1: type } of name.matchAll(REVERSE_CHAIN_RE)) {
      if (narrowed && index === 0) continue
      if (type && (PATIENT_COMPARTMENT.has(type) || PATIENT_LINKED.has(type))) return `${name} searches the ${type} records of every patient, so it cannot be confined to one.`
    }
  }
  return null
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object' || value === null) return []
  return Object.values(value).flatMap(strings)
}

function namesOtherPatient(params: URLSearchParams, body: string | undefined, patientId: string, serverUrl: string): boolean {
  const other = (value: string) => {
    const target = literalReferenceTarget(value, serverUrl)
    return target?.type === 'Patient' && target.id !== patientId
  }
  const subjects = [...params].filter(([name]) => SUBJECT_PARAMS.has(baseName(name))).map(([, value]) => value)
  if (subjects.some((value) => !value.includes('/') && value !== patientId)) return true
  return [...[...params.values()].flatMap((value) => value.split(',')), ...strings(parseJson(body))].some(other)
}

function withoutShaping(queryString: string): string {
  const params = queryParams(queryString)
  const shaping = [...new Set(params.keys())].filter((name) => SHAPING_PARAMS.has(baseName(name)))
  if (shaping.length === 0) return queryString
  for (const name of shaping) params.delete(name)
  return params.size > 0 ? `?${params.toString()}` : ''
}

function boundReach(ctx: AccessControlContext, queryString: string, body: string | undefined, patientId: string): QueryDecision {
  const path = parseFhirPath(ctx.resourcePath, ctx.method)
  const form = formParams(ctx.resourcePath, ctx.method, body)
  const params = new URLSearchParams([...queryParams(queryString), ...form])
  const narrowed = path.hasSearchSemantics && !!path.resourceType && compartmentSearchParam(path.resourceType, patientId) !== null
  const chained = reverseChainRefusal(params, narrowed)
  if (chained) return refusal(chained)
  if (!reachesBeyond(ctx.resourcePath, ctx.method, params)) {
    return { allowed: true, queryString: path.isOperation ? withoutShaping(queryString) : queryString }
  }
  if (path.isOperation && namesOtherPatient(params, body, patientId, ctx.serverUrl)) return refusal(OWN_RECORD_ONLY)
  const shaped = [...form.keys()].find((name) => SHAPING_PARAMS.has(baseName(name)))
  if (shaped) return refusal(`${shaped} in a form body would drop what places a record with its patient. Leave it out.`)
  return { allowed: true, queryString: withoutShaping(queryString) }
}

async function checkSecurityContext(ctx: AccessControlContext, queryString: string, resourceType: string, id: string, patientId: string): Promise<QueryDecision> {
  const lookup = await lookupStored(ctx, resourceType, id, 'patient resource ownership check')
  if (lookup.status === 'unverifiable') return upstreamUnverifiable(OWNERSHIP_UNVERIFIABLE)
  if (lookup.status === 'found' && patientCompartmentVerdict(lookup.resource, patientId, ctx.serverUrl).member) {
    return { allowed: true, queryString }
  }
  return refusal(`${resourceType}/${id} does not belong to your patient record`)
}

async function decide(ctx: AccessControlContext, requested: string, body: string | undefined, patientId: string): Promise<QueryDecision> {
  const unconfinable = unconfinableRead(ctx.resourcePath, ctx.method, patientId)
  if (unconfinable) return refusal(unconfinable)
  const bounded = boundReach(ctx, requested, body, patientId)
  if (!bounded.allowed) return bounded
  const { queryString } = bounded

  const path = parseFhirPath(ctx.resourcePath, ctx.method)
  const resourceType = path.resourceType
  if (resourceType && path.resourceId && confinedBySecurityContext(resourceType)) {
    return checkSecurityContext(ctx, queryString, resourceType, path.resourceId, patientId)
  }
  const param = resourceType ? compartmentSearchParam(resourceType, patientId) : null
  if (!resourceType || !param) return { allowed: true, queryString }
  if (path.hasSearchSemantics) return { allowed: true, queryString: withParam(queryString, param) }

  const id = path.isInstance ? path.resourceId : null
  if (!id || resourceType === 'Patient' || PATIENT_LINKED.has(resourceType)) return { allowed: true, queryString }
  const lookup = await lookupStored(ctx, resourceType, id, 'patient resource ownership check', `&${paramPair(param)}`)
  if (lookup.status === 'unverifiable') return upstreamUnverifiable(OWNERSHIP_UNVERIFIABLE)
  if (lookup.status === 'absent') return refusal(`${resourceType}/${id} does not belong to your patient record`)
  return { allowed: true, queryString }
}

/** Whether a read decision narrows the query and whether it refuses; audit-only does neither and logs. */
export interface ReadEnforcement {
  narrow: boolean
  refuse: boolean
}

/** Runs for anything but a write once the patient is known. */
export async function confinePatientRead(
  ctx: AccessControlContext,
  queryString: string,
  compartment: string,
  enforcement: ReadEnforcement,
  body?: string,
): Promise<AccessControlResult> {
  const patientId = compartmentPatientId(compartment)
  const decision = await decide(ctx, queryString, body, patientId)
  if (!decision.allowed) return outsideCompartment('Read', ctx, compartment, queryString, decision, enforcement.refuse)
  const params = new URLSearchParams([...queryParams(queryString), ...formParams(ctx.resourcePath, ctx.method, body)])
  const confined: AnswerConfinement = { patientId, reaches: reachesBeyond(ctx.resourcePath, ctx.method, params) }
  if (enforcement.narrow || decision.queryString === queryString) return { allowed: true, modifiedQueryString: decision.queryString, confined }
  logger.fhir.info('Patient-compartment narrowing not applied (audit-only)', {
    compartment,
    method: ctx.method,
    resourcePath: ctx.resourcePath,
    wouldNarrowTo: decision.queryString,
    server: ctx.serverName,
  })
  return { allowed: true, modifiedQueryString: queryString, confined }
}
