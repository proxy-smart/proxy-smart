// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { parseTokenScopes } from '@proxy-smart/auth'
import { logger } from '../logger'
import { parseFhirPath } from '../fhir-capabilities'
import { formParams, queryParams, requestResourceType } from '../fhir-request-type'
import { operationOutcome } from '../fhir-operation-outcome'
import { UNSCREENABLE_OPERATIONS } from '../fhir-operation-policy'
import { handledBy, PATIENT_COMPARTMENT, PATIENT_LINKED, recordPatients } from '../patient-compartment/definition'
import { lookupStored } from '../patient-compartment/stored-resource'
import { writtenPatients } from './record-custody'
import type { AccessControlContext } from '../smart-access-control'
import { isRecord, optionalString, parseJsonRecord } from '../type-guards'
import { buildConsentContext, consentDecisionFor, getConsentConfig, isOwnRecord, logAuditEntry, type PatientConsentDecision } from './consent-service'
import { patientRegistration } from './patient-registration'
import { consentOperation } from './provision-rules'
import { screenAnswer, type RefusalTest, type ScreenedAnswer } from './screen-answer'
import { refusal, upstreamUnverifiable, type AccessDecision } from '../access-decision'
import { upstreamFetch } from '../upstream-fetch'
import type { ConsentConfig, SmartTokenPayload } from './types'
import { fhirUserOfToken, normalizeFhirUser } from '../patient-context'
import { upstreamFhirQuery } from '../fhir-upstream-query'
import {
  ACCESS_REQUEST_TASK, DEMOGRAPHICS_REASON, PATIENT_LOOKUP_LIMIT, chartProbes, confineDemographics, isConsentApp, isExemptClient, isOwnAccessRequest,
  patientLookupOf, patientsIn, type DemographicsScreen, type PatientLookup,
} from './consent-app-access'

export interface ConsentScreenContext {
  tokenPayload: SmartTokenPayload
  serverName: string
  serverUrl: string
  referenceBase: string
  authHeader: string
  resourcePath: string
  method: string
  /** Names of the request's search parameters, from its query and a POST search form. */
  paramNames?: readonly string[]
  /** The answer is screened for consent whatever the token's scopes, as when the patient's consents decide record by record. */
  screenConsent?: boolean
  /** Whether the request looks one patient up; anything else counts as browsing. */
  patientLookup?: PatientLookup
}

export interface ScreenedRequest {
  tokenPayload: SmartTokenPayload
  resourcePath: string
  method: string
  body?: string
  screenConsent?: boolean
}

export type ScreenableQuery = { allowed: true; queryString: string } | { allowed: false; status: number; body: Record<string, unknown> }

const BROAD_CONTEXTS = ['user/', 'system/', 'agent/']
const CONSENT_DENIED = 'The patient has not granted this client access to their record.'
const REGISTRATION_HINT = 'If this app registers new patients, an administrator can allow that in its settings (registersPatients).'
const CONSENT_UNVERIFIABLE = 'The record this write changes could not be checked right now. Please try again.'
const UNSCREENABLE_SUMMARIES: ReadonlySet<string> = new Set(['count', 'text'])

export function screensConsent(tokenPayload: SmartTokenPayload): boolean {
  return [...parseTokenScopes(tokenPayload)].some((scope) => BROAD_CONTEXTS.some((context) => scope.startsWith(context)))
}

/** Whom the token speaks for, as a local `Type/id`; null when it names nobody. */
async function callerOf(tokenPayload: Record<string, unknown>): Promise<string | null> {
  const fhirUser = await fhirUserOfToken(tokenPayload)
  return fhirUser ? normalizeFhirUser(fhirUser) : null
}

/** The patients whose consent a record needs: none for a linked record the caller handles, as the Task they asked for. */
function governedPatients(resource: unknown, config: ConsentConfig, referenceBase: string, caller: string | null): string[] {
  if (!isRecord(resource) || typeof resource.resourceType !== 'string') return []
  const type = resource.resourceType
  if (config.exemptResourceTypes.includes(type)) return []
  if (config.requiredForResourceTypes.length > 0 && !config.requiredForResourceTypes.includes(type)) return []
  if (caller && handledBy(resource, caller, referenceBase)) return []
  return recordPatients(resource, referenceBase)
}

/** Each patient's consent decision for the requester; none for the requester's own record or an exempt client. */
async function patientDecisions(ctx: ConsentScreenContext, config: ConsentConfig, patientIds: readonly string[]): Promise<Map<string, PatientConsentDecision>> {
  const decisions = new Map<string, PatientConsentDecision>()
  if (patientIds.length === 0) return decisions
  const base = await buildConsentContext(ctx.tokenPayload, ctx.serverName, ctx.resourcePath, ctx.method, ctx.paramNames)
  if (isExemptClient(config, base.clientId)) return decisions
  await Promise.all([...new Set(patientIds)].map(async (patientId) => {
    const context = { ...base, patientId }
    if (await isOwnRecord(context, ctx.serverUrl, ctx.authHeader)) return
    decisions.set(patientId, await consentDecisionFor(context, ctx.serverUrl, ctx.authHeader, config))
  }))
  return decisions
}

async function refusedPatients(ctx: ConsentScreenContext, config: ConsentConfig, patientIds: readonly string[]): Promise<Set<string>> {
  const decisions = await patientDecisions(ctx, config, patientIds)
  return new Set([...decisions].filter(([, { decision }]) => decision !== 'permit').map(([patientId]) => patientId))
}

/** Which records of an answer must come out: those of patients who did not consent, and those their consents rule out one by one. */
async function refusedRecords(ctx: ConsentScreenContext, config: ConsentConfig, patientIds: readonly string[], resources: readonly unknown[], caller: string | null): Promise<RefusalTest> {
  const decisions = await patientDecisions(ctx, config, patientIds)
  const refused = new Set<string>()
  const refusedOne = new Map<string, Set<unknown>>()
  for (const [patientId, { decision, recordDecision }] of decisions) {
    if (decision !== 'permit' && !recordDecision) refused.add(patientId)
  }
  await Promise.all(resources.map(async (resource) => {
    for (const patientId of governedPatients(resource, config, ctx.referenceBase, caller)) {
      const decide = decisions.get(patientId)?.recordDecision
      if (!decide || await decide(resource, ctx.referenceBase) === 'permit') continue
      const records = refusedOne.get(patientId) ?? new Set<unknown>()
      refusedOne.set(patientId, records.add(resource))
    }
  }))
  return (patientId, resource) => refused.has(patientId) || (refusedOne.get(patientId)?.has(resource) ?? false)
}

/** The consent app filing, or withdrawing, its own access request: a new one, or a stored one it filed and still files. */
async function filesOwnAccessRequest(ctx: AccessControlContext, body: string | undefined): Promise<boolean> {
  const clientId = optionalString(ctx.tokenPayload.azp) ?? optionalString(ctx.tokenPayload.sub) ?? 'unknown'
  const caller = await callerOf(ctx.tokenPayload)
  const { resourceType, resourceId } = parseFhirPath(ctx.resourcePath, ctx.method)
  if (!caller || resourceType !== 'Task' || !isConsentApp(getConsentConfig(), clientId)) return false
  if (!isOwnAccessRequest(parseJsonRecord(body), caller, ctx.serverUrl)) return false
  if (!resourceId) return ctx.method === 'POST'
  if (ctx.method !== 'PUT') return false
  const stored = await lookupStored(ctx, resourceType, resourceId, 'access request lookup')
  return stored.status === 'found' && isOwnAccessRequest(stored.resource, caller, ctx.serverUrl)
}

/** The charts a write touches, for its consent check; none when the consent app files its own access request. */
export async function chartsWritten(ctx: AccessControlContext, body: string | undefined): Promise<string[] | null> {
  return await filesOwnAccessRequest(ctx, body) ? [] : writtenPatients(ctx, body)
}

/** Every chart a broad-scope write touches needs the patient's consent, as for a read. */
export async function enforceWriteConsent(ctx: ConsentScreenContext, chartsOf: () => Promise<string[] | null>): Promise<AccessDecision> {
  const config = getConsentConfig()
  if (!config.enabled || config.mode === 'disabled') return { allowed: true }
  if (consentOperation(ctx.method, ctx.resourcePath) === 'read' || !screensConsent(ctx.tokenPayload)) return { allowed: true }
  const type = parseFhirPath(ctx.resourcePath, ctx.method).resourceType
  if (!type || !governedType(config, type)) return { allowed: true }
  const patients = await chartsOf()
  if (!patients) return upstreamUnverifiable(CONSENT_UNVERIFIABLE)
  const refused = await refusedPatients(ctx, config, patients)
  if (refused.size === 0) return { allowed: true }
  const requester = await buildConsentContext(ctx.tokenPayload, ctx.serverName, ctx.resourcePath, ctx.method)
  const registration = await patientRegistration({ ...ctx, upstreamFetch }, requester, [...refused])
  if (registration === 'allowed') {
    for (const patientId of refused) {
      logAuditEntry({
        ...requester, patientId, timestamp: new Date().toISOString(), decision: 'permit', consentId: null,
        reason: 'The app registers new patients, and this one has no consent yet', mode: config.mode, enforced: config.mode === 'enforce',
      })
    }
    return { allowed: true }
  }
  const enforce = config.mode === 'enforce'
  logger.consent.warn('Write into the record of a patient who has not consented', {
    resourcePath: ctx.resourcePath, method: ctx.method, server: ctx.serverName, patients: [...refused], wouldDeny: !enforce,
  })
  if (!enforce) return { allowed: true }
  if (registration === 'unverifiable') return upstreamUnverifiable(CONSENT_UNVERIFIABLE)
  return refusal(registration === 'enable' ? `${CONSENT_DENIED} ${REGISTRATION_HINT}` : CONSENT_DENIED, 'consent_denied')
}

/** An operation answers outside the answer screen: one record is decided by its patients' consents, unscreenable ones across records are refused. */
export async function enforceOperationConsent(
  ctx: ConsentScreenContext,
  patientsOf: (resourceType: string, id: string) => Promise<string[] | null>,
): Promise<AccessDecision> {
  const config = getConsentConfig()
  if (!config.enabled || config.mode === 'disabled' || !screensConsent(ctx.tokenPayload)) return { allowed: true }
  if (isExemptClient(config, ctx.tokenPayload.azp || ctx.tokenPayload.sub || 'unknown')) return { allowed: true }
  const path = parseFhirPath(ctx.resourcePath, ctx.method)
  if (!path.isOperation || (path.resourceType && !governedType(config, path.resourceType))) return { allowed: true }
  if (!path.resourceType || !path.resourceId) {
    return UNSCREENABLE_OPERATIONS.has(path.operationName ?? '') ? refuseOperation(ctx, config, []) : { allowed: true }
  }
  const patients = await patientsOf(path.resourceType, path.resourceId)
  if (!patients) return upstreamUnverifiable(CONSENT_UNVERIFIABLE)
  const refused = await refusedPatients(ctx, config, patients)
  return refused.size === 0 ? { allowed: true } : refuseOperation(ctx, config, [...refused])
}

function refuseOperation(ctx: ConsentScreenContext, config: ConsentConfig, patients: string[]): AccessDecision {
  const enforce = config.mode === 'enforce'
  logger.consent.warn('Operation the patients\' consents do not cover', { resourcePath: ctx.resourcePath, method: ctx.method, server: ctx.serverName, patients, wouldDeny: !enforce })
  return enforce ? refusal(CONSENT_DENIED, 'consent_denied') : { allowed: true }
}

function governedType(config: ConsentConfig, resourceType: string): boolean {
  if (!(PATIENT_COMPARTMENT.has(resourceType) || PATIENT_LINKED.has(resourceType)) || config.exemptResourceTypes.includes(resourceType)) return false
  return config.requiredForResourceTypes.length === 0 || config.requiredForResourceTypes.includes(resourceType)
}

/** Whether this read's answer is screened per patient: consent is on and no exemption covers the client, scopes or type. */
function screensRead(req: ScreenedRequest, config: ConsentConfig): boolean {
  if (!config.enabled || config.mode === 'disabled') return false
  if (consentOperation(req.method, req.resourcePath) !== 'read' || !(req.screenConsent || screensConsent(req.tokenPayload))) return false
  const clientId = req.tokenPayload.azp || req.tokenPayload.sub || 'unknown'
  if (isExemptClient(config, clientId)) return false
  const path = parseFhirPath(req.resourcePath, req.method)
  if (!path.resourceType) return path.isOperation || path.hasSearchSemantics
  return governedType(config, path.resourceType)
}

function elementRoots(resourceType: string): string[] {
  const membership = PATIENT_COMPARTMENT.get(resourceType) ?? PATIENT_LINKED.get(resourceType)
  return [...new Set([...(membership?.elements ?? []), ...(membership?.handlers ?? [])].map((path) => path.split('.')[0] ?? path))]
}

function unscreenable(message: string): ScreenableQuery {
  return { allowed: false, status: 403, body: operationOutcome('forbidden', message) }
}

/**
 * A read whose answer the consent screen could not check is refused, or narrowed so it can be:
 * a count or a narrative carries no patient reference, and _elements must keep the elements naming the patient.
 */
export function screenableQuery(req: ScreenedRequest, queryString: string): ScreenableQuery {
  const config = getConsentConfig()
  if (!screensRead(req, config)) return { allowed: true, queryString }
  const query = queryParams(queryString)
  const form = formParams(req.resourcePath, req.method, req.body)
  const params = [...query, ...form]
  const summary = params.find(([name, value]) => name === '_summary' && UNSCREENABLE_SUMMARIES.has(value))?.[1]
  const hasElements = params.some(([name]) => name === '_elements')
  const probes = chartProbes(config, clientIdOf(req.tokenPayload), params.map(([name]) => name))
  const enforce = config.mode === 'enforce'
  if (probes.length > 0 && enforce) {
    return unscreenable(`${probes.join(', ')} would test records the patient has not shared. The consent app searches patients by their own details only.`)
  }
  const capped = enforce && lookupCapped(req, config, query, params)
  if (!summary && !hasElements) return { allowed: true, queryString: capped ? `?${query.toString()}` : queryString }

  logger.consent.warn('Read whose answer cannot be screened for consent as asked', { resourcePath: req.resourcePath, summary, elements: hasElements, wouldDeny: !enforce })
  if (!enforce) return { allowed: true, queryString }

  if (summary) {
    return unscreenable(`_summary=${summary} answers without the patient references consent is checked against. Search without it while consent is enforced.`)
  }
  const type = requestResourceType(req.resourcePath, req.method, params.map(([name]) => name))
  if (!type || form.has('_elements')) {
    return unscreenable('_elements on a read that returns several resource types, or sent in a form body, would drop the patient references consent is checked against. Leave _elements out while consent is enforced.')
  }
  const requested = query.getAll('_elements').flatMap((value) => value.split(',')).map((name) => name.trim()).filter(Boolean)
  query.set('_elements', [...new Set([...requested, ...elementRoots(type)])].join(','))
  return { allowed: true, queryString: `?${query.toString()}` }
}

const clientIdOf = (tokenPayload: SmartTokenPayload): string => tokenPayload.azp || tokenPayload.sub || 'unknown'

/** The consent app's lookup is capped: one page past the limit shows there were more matches than it may list. */
function lookupCapped(req: ScreenedRequest, config: ConsentConfig, query: URLSearchParams, params: [string, string][]): boolean {
  const path = parseFhirPath(req.resourcePath, req.method)
  if (!isConsentApp(config, clientIdOf(req.tokenPayload)) || path.resourceType !== 'Patient' || path.resourceId) return false
  if (patientLookupOf(new URLSearchParams(params)) !== 'targeted') return false
  query.set('_count', String(PATIENT_LOOKUP_LIMIT + 1))
  return true
}

async function filedAccessRequest(ctx: ConsentScreenContext, fhirUser: string | null, patientId: string): Promise<boolean> {
  if (!fhirUser) return false
  const url = new URL(`${ctx.serverUrl}/Task`)
  url.searchParams.set('code', `${ACCESS_REQUEST_TASK.system}|${ACCESS_REQUEST_TASK.code}`)
  url.searchParams.set('patient', `Patient/${patientId}`)
  url.searchParams.set('requester', normalizeFhirUser(fhirUser))
  url.searchParams.set('status:not', 'entered-in-error')
  url.searchParams.set('_count', '1')
  const found = await upstreamFhirQuery({ serverName: ctx.serverName, authHeader: ctx.authHeader, upstreamFetch }, url.href, 'access request lookup')
  return !!found && Array.isArray(found.entry) && found.entry.length > 0
}

/** For the consent app: which patients of an answer it sees only as their demographics, and what it filed for them. */
export async function demographicsScreen(ctx: ConsentScreenContext, config: ConsentConfig, body: unknown): Promise<DemographicsScreen> {
  const decisions = await patientDecisions(ctx, config, patientsIn(body).flatMap(({ id }) => (typeof id === 'string' ? [id] : [])))
  const requester = await buildConsentContext(ctx.tokenPayload, ctx.serverName, ctx.resourcePath, ctx.method)
  return {
    lookup: ctx.patientLookup ?? 'browse',
    unconsented: async (patient) => {
      const decided = typeof patient.id === 'string' ? decisions.get(patient.id) : undefined
      if (!decided || decided.decision === 'permit') return false
      return !decided.demographicsOnly || await decided.demographicsOnly(patient, ctx.referenceBase)
    },
    requested: (patientId) => filedAccessRequest(ctx, requester.fhirUser, patientId),
    shown: (patientId) => logAuditEntry({
      ...requester, patientId, timestamp: new Date().toISOString(), decision: 'permit', consentId: null, resourceType: 'Patient',
      reason: DEMOGRAPHICS_REASON, mode: config.mode, enforced: config.mode === 'enforce',
    }),
  }
}

/** The consent app's answer with patients who have not consented trimmed to their demographics, or left out. */
export async function confineConsentApp(ctx: ConsentScreenContext, answer: ScreenedAnswer, config: ConsentConfig = getConsentConfig()): Promise<ScreenedAnswer> {
  if (config.mode !== 'enforce' || !isConsentApp(config, clientIdOf(ctx.tokenPayload)) || patientsIn(answer.body).length === 0) return answer
  return confineDemographics(answer, await demographicsScreen(ctx, config, answer.body))
}

function isSearchset(body: unknown): body is Record<string, unknown> {
  return isRecord(body) && body.resourceType === 'Bundle' && body.type === 'searchset'
}

function entryCount(body: Record<string, unknown>): number {
  return Array.isArray(body.entry) ? body.entry.length : 0
}

function hasNextPage(body: Record<string, unknown>): boolean {
  return Array.isArray(body.link) && body.link.some((link) => isRecord(link) && link.relation === 'next')
}

/** A total is kept only when the screened answer accounts for it: nothing taken out and no page left to screen. */
function withVerifiedTotal(before: ScreenedAnswer, after: ScreenedAnswer): ScreenedAnswer {
  if (!isSearchset(before.body) || !isSearchset(after.body) || !('total' in after.body)) return after
  if (entryCount(before.body) === entryCount(after.body) && !hasNextPage(after.body)) return after
  return { status: after.status, body: Object.fromEntries(Object.entries(after.body).filter(([key]) => key !== 'total')) }
}

const NOT_SCREENABLE: ScreenedAnswer = {
  status: 406,
  body: operationOutcome('not-supported', 'Records are screened for patient consent before they are returned, which needs a FHIR JSON answer. Ask for _format=json.'),
}

export async function screenUnconsentedRecords(ctx: ConsentScreenContext, answer: ScreenedAnswer): Promise<ScreenedAnswer> {
  const config = getConsentConfig()
  if (!config.enabled || config.mode === 'disabled' || consentOperation(ctx.method, ctx.resourcePath) !== 'read') return answer
  return confineConsentApp(ctx, await screenConsentedRecords(ctx, config, answer), config)
}

async function screenConsentedRecords(ctx: ConsentScreenContext, config: ConsentConfig, answer: ScreenedAnswer): Promise<ScreenedAnswer> {
  if (!(ctx.screenConsent || screensConsent(ctx.tokenPayload))) return answer
  const enforce = config.mode === 'enforce'
  if (answer.status < 300 && typeof answer.body === 'string' && answer.body.length > 0 && screensRead(ctx, config)) {
    logger.consent.warn('Answer that cannot be screened for consent', { resourcePath: ctx.resourcePath, server: ctx.serverName, wouldDeny: !enforce })
    return enforce ? NOT_SCREENABLE : answer
  }
  const caller = await callerOf(ctx.tokenPayload)
  const screened = await screenAnswer(answer, {
    patientsOf: (resource) => governedPatients(resource, config, ctx.referenceBase, caller),
    refusedAmong: (patientIds, resources) => refusedRecords(ctx, config, patientIds, resources, caller),
    enforce,
    refusal: { status: 403, body: { error: 'consent_denied', message: CONSENT_DENIED } },
    unverifiable: answer,
    report: (detail) => logger.consent.warn('Records without consent taken out of an answer', { ...detail, server: ctx.serverName, wouldDeny: !enforce }),
  })
  return enforce && screensRead(ctx, config) ? withVerifiedTotal(answer, screened) : screened
}
