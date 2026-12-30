// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// "Consent" here is always the FHIR Consent resource, never Keycloak's OAuth consent screen.
// It gates disclosure to someone else; reaching one's own record needs none (isSelfAccess).

import { parseTokenScopes } from '@proxy-smart/auth'
import {
  type FhirConsent,
  type ConsentCheckContext,
  type ConsentCheckResult,
  type ConsentAuditEntry,
  type ConsentConfig,
  type ConsentDecision,
  type SmartTokenPayload,
  isFhirConsent,
} from './types'
import { UPSTREAM_PAGE_SIZE, bundleResources } from '../fhir-bundle'
import { addedBy, addedByRequester } from './added-by-requester'
import { consentRecordOf } from './consent-record'
import { actingPractitioner, requesterOrganizations } from './organization-membership'
import { consentOperation, decidingConsent, namesAnAuthor, namesAnOrganization, type ConsentRequest } from './provision-rules'
import { consentCache } from './consent-cache'
import { resolveFhirUserForClient } from './person-resolver'
import { logger } from '../logger'
import { getRuntimeConsentConfig } from '../runtime-config'
import { consentMetricsLogger, type ConsentDecisionEvent } from '../consent-metrics-logger'
import { fhirUserOfToken, ownPatientIdOf, resolveTokenPatientId } from '../patient-context'
import { isRecord, optionalString } from '../type-guards'
import { PATIENT_COMPARTMENT } from '../patient-compartment/definition'
import { consentAppReads, isExemptClient, withDemographics } from './consent-app-access'
import { upstreamFetch } from '../upstream-fetch'
import { requestResourceType } from '../fhir-request-type'
import { accessLookupHeaders } from '../fhir-upstream-query'

// The token decides whose consent governs; the path is a last resort so the check is never skipped.
async function extractPatientId(
  tokenPayload: SmartTokenPayload,
  resourcePath: string
): Promise<string | null> {
  const fromToken = await resolveTokenPatientId(tokenPayload)
  if (fromToken) {
    return fromToken
  }

  const patientMatch = resourcePath.match(/^Patient\/([^/]+)/)
  if (patientMatch) {
    return patientMatch[1]
  }

  return null
}

function extractResourceId(resourcePath: string): string | null {
  const match = resourcePath.match(/^[A-Z][a-zA-Z]+\/([^/?]+)/)
  return match ? match[1] : null
}

export async function buildConsentContext(
  tokenPayload: SmartTokenPayload,
  serverName: string,
  resourcePath: string,
  method: string,
  paramNames: readonly string[] = [],
): Promise<ConsentCheckContext> {
  return {
    patientId: await extractPatientId(tokenPayload, resourcePath),
    clientId: tokenPayload.azp || tokenPayload.sub || 'unknown',
    resourceType: requestResourceType(resourcePath, method, paramNames),
    resourceId: extractResourceId(resourcePath),
    method: method.toUpperCase(),
    resourcePath,
    serverName,
    scopes: [...parseTokenScopes(tokenPayload)],
    fhirUser: await fhirUserOfToken(tokenPayload) || null,
    userId: tokenIdentity(tokenPayload).userId,
  }
}

async function fetchConsents(
  serverUrl: string,
  patientId: string,
  clientId: string,
  authHeader: string
): Promise<FhirConsent[] | null> {
  // Actor filtering happens in memory; FHIR Consent search support for actor queries is uneven.
  const searchUrl = `${serverUrl}/Consent?patient=Patient/${patientId}&status=active&_count=${UPSTREAM_PAGE_SIZE}`

  logger.consent.debug('Fetching consents from FHIR server', { 
    searchUrl: searchUrl.replace(serverUrl, '[server]'),
    patientId,
    clientId
  })

  try {
    const response = await upstreamFetch(searchUrl, { method: 'GET', headers: accessLookupHeaders(authHeader) })

    if (!response.ok) {
      logger.consent.warn('Failed to fetch consents', { 
        status: response.status,
        statusText: response.statusText
      })
      return null
    }

    const bundle: unknown = await response.json()
    const consents = bundleResources(bundle, isFhirConsent)

    logger.consent.debug('Fetched consents', {
      total: isRecord(bundle) ? bundle.total : undefined,
      returned: consents.length 
    })

    return consents
  } catch (error) {
    logger.consent.error('Error fetching consents', { 
      error: error instanceof Error ? error.message : 'Unknown error' 
    })
    return null
  }
}

type IalAuditSummary = ConsentDecisionEvent['ial']

/** Log a consent decision for the audit trail; an `ialCheck` key marks a combined Consent+IAL decision. */
export function logAuditEntry(
  entry: ConsentAuditEntry & { ialCheck?: IalAuditSummary },
  extra?: { cached?: boolean; checkDurationMs?: number },
): void {
  const level = entry.decision === 'deny' && entry.enforced ? 'warn' : 'info'
  const withIal = entry.ialCheck !== undefined
  const ial = entry.ialCheck ?? null

  logger.consent[level](withIal ? 'Consent+IAL decision' : 'Consent decision', {
    decision: entry.decision,
    enforced: entry.enforced,
    mode: entry.mode,
    consentId: entry.consentId,
    patientId: entry.patientId,
    clientId: entry.clientId,
    resourceType: entry.resourceType,
    method: entry.method,
    serverName: entry.serverName,
    reason: entry.reason,
    ...(withIal && {
      ial: ial && { allowed: ial.allowed, level: ial.actualLevel, required: ial.requiredLevel, sensitive: ial.isSensitiveResource },
    }),
  })

  consentMetricsLogger.logDecision({
    ...(withIal && { ial }),
    decision: entry.decision,
    enforced: entry.enforced,
    mode: entry.mode,
    consentId: entry.consentId,
    patientId: entry.patientId,
    clientId: entry.clientId,
    userId: entry.userId,
    username: null,
    resourceType: entry.resourceType,
    resourcePath: entry.resourcePath,
    serverName: entry.serverName,
    method: entry.method,
    reason: entry.reason,
    cached: extra?.cached ?? false,
    checkDurationMs: extra?.checkDurationMs ?? 0,
  }).catch((error: unknown) => logger.consent.error('Failed to record consent decision metrics', undefined, error))
}

/** Realm attributes merged over env vars. */
export function getConsentConfig(): ConsentConfig {
  return getRuntimeConsentConfig()
}

async function planConsentCheck(
  context: ConsentCheckContext,
  consentConfig: ConsentConfig,
  ownPatientOf: OwnPatientResolver,
): Promise<{ skip: string } | { patientId: string }> {
  if (!consentConfig.enabled || consentConfig.mode === 'disabled') {
    return { skip: 'Consent enforcement disabled' }
  }

  if (isExemptClient(consentConfig, context.clientId)) {
    return { skip: `Client ${context.clientId} is exempt from consent checks` }
  }

  if (context.resourceType && consentConfig.exemptResourceTypes.includes(context.resourceType)) {
    return { skip: `Resource type ${context.resourceType} is exempt from consent checks` }
  }

  // A consent governs disclosure of the patient's own data, which is what the compartment holds.
  if (context.resourceType && !PATIENT_COMPARTMENT.has(context.resourceType)) {
    return { skip: `Resource type ${context.resourceType} is outside the patient compartment` }
  }

  if (consentConfig.requiredForResourceTypes.length > 0) {
    if (!context.resourceType || !consentConfig.requiredForResourceTypes.includes(context.resourceType)) {
      return { skip: `Resource type ${context.resourceType || 'unknown'} not in required list` }
    }
  }

  if (!context.patientId) {
    return { skip: 'No patient context - cannot check consent' }
  }

  if (await isSelfAccess(context, ownPatientOf)) {
    return { skip: 'Patient is accessing their own record' }
  }

  return { patientId: context.patientId }
}

// Per request, not per client: the same app used by a practitioner is still a disclosure.
async function isSelfAccess(context: ConsentCheckContext, ownPatientOf: OwnPatientResolver): Promise<boolean> {
  if (!context.fhirUser || !context.patientId) return false
  return await ownPatientIdOf(context.fhirUser, ownPatientOf) === context.patientId
}

/** The Patient a Person fhirUser links to, as a reference, or undefined. */
type OwnPatientResolver = (fhirUser: string) => Promise<string | undefined>

export function tokenIdentity(tokenPayload: SmartTokenPayload): { userId: string | null } {
  return {
    userId: optionalString(tokenPayload.sub) || null,
  }
}

export async function checkConsent(
  tokenPayload: SmartTokenPayload,
  serverName: string,
  serverUrl: string,
  resourcePath: string,
  method: string,
  authHeader: string,
  configOverride?: ConsentConfig,
  paramNames: readonly string[] = [],
): Promise<ConsentCheckResult> {
  const startTime = performance.now()
  const context = await buildConsentContext(tokenPayload, serverName, resourcePath, method, paramNames)
  return checkConsentFor(context, serverUrl, authHeader, configOverride, startTime)
}

/** The consent decision for a request described by its context rather than read off a token, e.g. a launch about to be issued. */
export async function checkConsentFor(
  context: ConsentCheckContext,
  serverUrl: string,
  authHeader: string,
  configOverride?: ConsentConfig,
  startTime = performance.now(),
): Promise<ConsentCheckResult> {
  const consentConfig = configOverride ?? getConsentConfig()
  const { serverName, userId } = context

  const ownPatientOf: OwnPatientResolver = (fhirUser) =>
    resolveFhirUserForClient(fhirUser, true, serverUrl, serverName, authHeader).catch(() => undefined)
  const plan = await planConsentCheck(context, consentConfig, ownPatientOf)
  if ('skip' in plan) {
    const result: ConsentCheckResult = {
      decision: 'permit',
      consentId: null,
      reason: plan.skip,
      cached: false,
      checkDurationMs: performance.now() - startTime,
      context
    }

    if (consentConfig.mode === 'audit-only') {
      logAuditEntry({
        timestamp: new Date().toISOString(),
        decision: result.decision,
        consentId: result.consentId,
        patientId: context.patientId,
        clientId: context.clientId,
        userId,
        resourceType: context.resourceType,
        resourcePath: context.resourcePath,
        serverName: context.serverName,
        method: context.method,
        scopes: context.scopes,
        reason: result.reason,
        mode: consentConfig.mode,
        enforced: false
      }, { cached: false, checkDurationMs: result.checkDurationMs })
    }

    return result
  }

  const { decision, consentId: matchingConsentId, reason, cached, recordDecision } = await consentDecisionFor(
    { ...context, patientId: plan.patientId }, serverUrl, authHeader, consentConfig,
  )
  const checkDurationMs = performance.now() - startTime

  const result: ConsentCheckResult = {
    decision,
    consentId: matchingConsentId,
    reason,
    cached,
    checkDurationMs,
    context,
    ...(recordDecision && { perRecord: true }),
  }

  logAuditEntry({
    timestamp: new Date().toISOString(),
    decision: result.decision,
    consentId: result.consentId,
    patientId: context.patientId,
    clientId: context.clientId,
    userId,
    resourceType: context.resourceType,
    resourcePath: context.resourcePath,
    serverName: context.serverName,
    method: context.method,
    scopes: context.scopes,
    reason: result.reason,
    mode: consentConfig.mode,
    enforced: consentConfig.mode === 'enforce'
  }, { cached, checkDurationMs })

  return result
}

/** Whether enforcement refuses on this decision: a deny in enforce mode, unless a read's answer is screened record by record. */
export function consentRefuses(result: ConsentCheckResult, consentConfig: ConsentConfig = getConsentConfig()): boolean {
  const screened = result.perRecord === true && consentOperation(result.context.method, result.context.resourcePath) === 'read'
  return result.decision === 'deny' && !screened && consentConfig.mode === 'enforce'
}

export interface PatientConsentDecision {
  decision: ConsentDecision
  consentId: string | null
  reason: string
  cached: boolean
  /** When the consents decide record by record: the decision stays deny, and a read's answer is settled with this. */
  recordDecision?: (resource: unknown, base: string) => Promise<ConsentDecision>
  /** For the consent app: whether the patient's own consents leave it only their demographics of this record. */
  demographicsOnly?: (resource: unknown, base: string) => Promise<boolean>
}

/** The patient's consents' decision; for the consent app, the patient's demographics are let through record by record. */
export async function consentDecisionFor(
  context: ConsentCheckContext & { patientId: string },
  serverUrl: string,
  authHeader: string,
  consentConfig: ConsentConfig,
): Promise<PatientConsentDecision> {
  const decided = await patientConsentDecision(context, serverUrl, authHeader, consentConfig)
  if (decided.decision === 'permit' || !consentAppReads(consentConfig, context.clientId, context.resourceType)) return decided
  const byConsent = decided.recordDecision
  return {
    ...decided,
    reason: `${decided.reason}; the consent app sees only demographics`,
    recordDecision: withDemographics(byConsent),
    demographicsOnly: async (resource, base) => !byConsent || await byConsent(resource, base) !== 'permit',
  }
}

async function patientConsentDecision(
  context: ConsentCheckContext & { patientId: string },
  serverUrl: string,
  authHeader: string,
  consentConfig: ConsentConfig,
): Promise<PatientConsentDecision> {
  const cacheKey = { patientId: context.patientId, clientId: context.clientId, serverName: context.serverName }
  let consents = consentCache.get(cacheKey)
  const cached = consents !== null
  if (!consents) {
    // A failed lookup decides as no consent, but is not cached: the next request asks again.
    const fetched = await fetchConsents(serverUrl, context.patientId, context.clientId, authHeader)
    if (fetched) consentCache.set(cacheKey, fetched, consentConfig.cacheTtl)
    consents = fetched ?? []
  }

  const practitioner = consents.length > 0
    ? await actingPractitioner(context.fhirUser, (fhirUser) =>
      resolveFhirUserForClient(fhirUser, false, serverUrl, context.serverName, authHeader).catch(() => undefined))
    : null
  const request: ConsentRequest = {
    clientId: context.clientId,
    fhirUser: context.fhirUser,
    practitioner,
    organizations: namesAnOrganization(consents, serverUrl, context.clientId)
      ? await requesterOrganizations({ clientId: context.clientId, userId: context.userId, practitioner })
      : new Set<string>(),
    resourceType: context.resourceType,
    operation: consentOperation(context.method, context.resourcePath),
    serverUrl,
  }
  const settle = (operation: ConsentRequest['operation'], record?: ConsentRequest['record']) =>
    decidingConsent(consents, { ...request, operation, record })
  let deciding = settle(request.operation)
  if (!deciding && request.operation === 'change') {
    const asAdder = settle('add')
    if (asAdder?.ruling === 'permit' && await addedByRequester(context, serverUrl, authHeader)) deciding = asAdder
  }
  if (!deciding) return { decision: 'deny', consentId: null, reason: 'No valid consent found for this client and resource', cached }
  const consentId = deciding.consent.id ? `Consent/${deciding.consent.id}` : null
  const by = consentId || '(anonymous)'
  if (deciding.ruling === 'per-record') {
    const author = namesAnAuthor(consents) ? (type: string, id: string) => addedBy(type, id, serverUrl, authHeader) : null
    return {
      decision: 'deny',
      consentId,
      reason: `Consent ${by} decides record by record`,
      cached,
      recordDecision: async (resource, base) => {
        const record = await consentRecordOf(resource, base, author)
        const ruling = record ? settle(request.operation, record)?.ruling : undefined
        return ruling === 'permit' ? 'permit' : 'deny'
      },
    }
  }
  return deciding.ruling === 'permit'
    ? { decision: 'permit', consentId, reason: `Access permitted by consent ${by}`, cached }
    : { decision: 'deny', consentId, reason: `Access denied by consent ${by}`, cached }
}

export async function isOwnRecord(
  context: ConsentCheckContext,
  serverUrl: string,
  authHeader: string,
): Promise<boolean> {
  return isSelfAccess(context, (fhirUser) =>
    resolveFhirUserForClient(fhirUser, true, serverUrl, context.serverName, authHeader).catch(() => undefined))
}

export function getConsentCacheStats() {
  return consentCache.getStats()
}
