// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { nextPageUrl } from './fhir-bundle'
import { ORIGIN_VERIFY_HEADER } from './client-ip'
import { config } from '../config'
import type { FHIRServerInfo } from './fhir-server-store'
import { logger } from './logger'
import { checkConsentWithIal, getConsentConfig } from './consent'
import { consentRefuses } from './consent/consent-service'
import { consentOperation } from './consent/provision-rules'
import { formParams, queryParams, searchParamNames } from './fhir-request-type'
import { patientLookupOf } from './consent/consent-app-access'
import { chartsWritten, enforceOperationConsent, enforceWriteConsent, screenableQuery, screenUnconsentedRecords, screensConsent, type ConsentScreenContext } from './consent/consent-screen'
import { forgetConsentWrite } from './consent/consent-invalidation'
import { enforceRecordCustody, screenClosedRecords, type CustodyContext } from './consent/record-custody'
import { storedPatients } from './patient-compartment/stored-resource'
import { patientFilters } from './patient-compartment/definition'
import { enforceScopeAccess, enforceRoleBasedFiltering, type AccessControlContext } from './smart-access-control'
import { enforceScopeConstraints } from './smart-scope-constraints'
import { confineAnswer, type AnswerConfinement } from './patient-compartment/answer-confinement'
import type { ScreenedAnswer } from './consent/screen-answer'
import { enforceTenantIsolation } from './tenant-isolation'
import { enforceOperationPolicy, isRecordReadOperation } from './fhir-operation-policy'
import { enforceClientServerAccess } from './client-server-access'
import { enforceIncludeAccess } from './smart-include-access'
import { ERASE_OPERATION, eraseRecord } from './fhir-erasure'
import { eraseStudyImages } from './dicom-storage'
import { authoredRecords, authorRequest, isAuthoredExport, logAuthorAccess } from './fhir-author-access'
import { createdRecords, recordAuthorship } from './fhir-authorship'
import { linkedIdentityFor } from './authorship-identity'
import { resolveFhirUserForClient } from './consent/person-resolver'
import { fhirProxyMetricsLogger } from './fhir-proxy-metrics-logger'
import { tokenActorChain } from './token-context-store'
import { operationOutcome } from './fhir-operation-outcome'
import { optionalString } from './type-guards'
import { isPlainFhirPath } from '@proxy-smart/guards'
import { tokenClientId } from './jwt-claims'
import {
  getServerCapabilities, normalizeSearchParams, isInteractionSupported, isHistorySupported,
  isOperationSupported, isPageContinuation, isPatchFormatSupported, parseFhirPath, type FhirRequestContext, type ServerCapabilities,
} from './fhir-capabilities'
import { upstreamFetch, type UpstreamFetch } from './upstream-fetch'
import type { AccessDecision } from './access-decision'
import { traceFhirResourceType } from './tracing/server-span'
import { proxyBaseUrl } from './fhir-proxy-base'
import { withProxyDicomEndpoints } from './imaging/endpoints'
import { getRuntimeDicomServers } from './dicom-server-config'
import { enforceServerAudience, invalidTokenChallenge } from './fhir-audience-binding'
import { pageCursorCache, pageCursorOwner, type PageCursorGrant } from './cache/page-cursor-cache'
import { getRuntimeAccessControlConfig, resolveConsentAppUrl } from './runtime-config'
import { studyUidsOf } from './dicom-uid'
import type { DicomAccessDeps, ImagingStudySearch } from './dicomweb-access'
import { studyFiled } from './imaging/study-filing'
import { imagingStudyWriteRefusal } from './imaging/imaging-study-writes'
import { getServiceAccountToken } from './service-account'
import { attestedRecordRefusal } from './record-attestation/patient-write-guard'

/** One upstream FHIR server as the proxy reaches it. */
export interface FhirTarget {
  serverInfo: FHIRServerInfo
  serverName: string
  fhirVersion: string
  upstreamFetch: UpstreamFetch
}

export function createFhirTarget(serverInfo: FHIRServerInfo, serverName: string, fhirVersion: string): FhirTarget {
  return { serverInfo, serverName, fhirVersion, upstreamFetch }
}

export interface FhirCaller {
  tokenPayload: Record<string, unknown>
  authHeader: string
}

/** A FHIR interaction relative to the server base; `queryString` is '' or starts with '?'. */
export interface FhirRequestInput {
  method: string
  resourcePath: string
  queryString: string
  headers: Headers
  body?: string
}

export type FhirAuthorization =
  /** `screenReads`: the answer may hold records whose patient closed them, which must come out. */
  /** `screenConsent`: the answer is screened for patient consent, record by record where the consents ask for it. */
  | { allowed: true; queryString: string; tenantOrgId: string | null; screenReads: boolean; screenConsent?: boolean; confined?: AnswerConfinement
    /** Still being decided: the answer may be fetched, and must not go out before this allows it. */
    operationConsent?: Promise<AccessDecision> }
  | { allowed: false; status: number; body: Record<string, unknown>; headers?: Record<string, string> }

export interface FhirProxyResult {
  status: number
  headers: Record<string, string>
  body: unknown
}

const FORWARDED_RESPONSE_HEADER_RE = /content-type|etag|location|last-modified/

/** RFC 9110 connection-specific headers, the client's cookies, proxy credentials and CDN secret, and CORS: none is the upstream's business. */
const PROXY_ONLY_HEADERS: ReadonlySet<string> = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'cookie', 'origin', 'content-length', ORIGIN_VERIFY_HEADER,
])

const UPSTREAM_CONTROL_HEADERS: ReadonlySet<string> = new Set([
  'x-http-method-override', 'x-http-method', 'x-method-override', 'x-original-url', 'x-rewrite-url', 'x-override-url',
  'x-cascade', 'x-rewrite-history',
])

/** Request headers worth forwarding upstream. */
export function forwardableHeaders(source: Headers): Headers {
  const connectionScoped = new Set((source.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean))
  const headers = new Headers()
  source.forEach((v, k) => {
    if (PROXY_ONLY_HEADERS.has(k) || UPSTREAM_CONTROL_HEADERS.has(k) || connectionScoped.has(k) || k.startsWith('access-control-')) return
    headers.set(k, v)
  })
  headers.set('accept', 'application/fhir+json')
  return headers
}

function denied(status: number | undefined, body: Record<string, unknown> | undefined): Extract<FhirAuthorization, { allowed: false }> {
  return { allowed: false, status: status ?? 403, body: body ?? { error: 'access_denied' } }
}

/** A consent refusal, or null; `perRecord` when the patient's consents decide the read's answer record by record. */
async function checkConsent(target: FhirTarget, caller: FhirCaller, req: FhirRequestInput): Promise<FhirAuthorization | { perRecord: boolean }> {
  const consentResult = await checkConsentWithIal(
    caller.tokenPayload, target.serverName, target.serverInfo.url, req.resourcePath, req.method, caller.authHeader,
    searchParamNames(req.resourcePath, req.method, req.queryString, req.body),
  )
  const perRecord = consentResult.perRecord === true && consentOperation(req.method, req.resourcePath) === 'read'
  if (!consentRefuses(consentResult)) return { perRecord }
  const consentAppUrl = await resolveConsentAppUrl()
  return denied(403, {
    error: consentResult.ialCheck && !consentResult.ialCheck.allowed ? 'ial_verification_failed' : 'consent_denied',
    message: consentResult.reason,
    consentId: consentResult.consentId,
    patientId: consentResult.context.patientId,
    clientId: consentResult.context.clientId,
    resourceType: consentResult.context.resourceType,
    ...(consentAppUrl && {
      consentRequestUrl: consentAppUrl,
      hint: 'The patient has not granted consent for this access. You may request consent via the consent management app.',
    }),
  })
}

/** The whole decision on a request, with nothing left pending. */
export async function authorizeFhirRequest(target: FhirTarget, caller: FhirCaller, req: FhirRequestInput): Promise<FhirAuthorization> {
  const authorization = await authorizeUpToConsent(target, caller, req)
  return await pendingRefusal(authorization) ?? authorization
}

async function pendingRefusal(authorization: FhirAuthorization): Promise<Extract<FhirAuthorization, { allowed: false }> | null> {
  const consent = authorization.allowed ? await authorization.operationConsent : undefined
  return consent && !consent.allowed ? denied(consent.status, { error: consent.error, message: consent.message }) : null
}

/** {@link authorizeRecordAccess}, then the studies a written ImagingStudy names; a record read may still await its `operationConsent`. */
async function authorizeUpToConsent(target: FhirTarget, caller: FhirCaller, req: FhirRequestInput): Promise<FhirAuthorization> {
  const authorization = await authorizeRecordAccess(target, caller, req)
  if (!authorization.allowed) return authorization
  const filing = await imagingStudyWriteRefusal(caller, req, {
    mode: () => getRuntimeAccessControlConfig().roleBasedFiltering,
    ...imagingStudyLookups(target),
  })
  return filing ? denied(filing.status, { error: filing.error, message: filing.message }) : authorization
}

/** ImagingStudy searches as the caller through this pipeline, and whether any ImagingStudy names a study, on one server. */
export function imagingStudyLookups(target: FhirTarget): Pick<DicomAccessDeps, 'searchImagingStudies' | 'studyFiled'> {
  return {
    searchImagingStudies: async (caller, query): Promise<ImagingStudySearch> => {
      const headers = new Headers({ authorization: caller.authHeader, accept: 'application/fhir+json' })
      const queryString = `?${query}`
      const { status, body } = isPageContinuation(new URLSearchParams(query))
        ? await executeFhirPage(target, caller, queryString, headers)
        : await executeFhirRequest(target, caller, { method: 'GET', resourcePath: 'ImagingStudy', queryString, headers })
      if (status !== 200) return { status, studyUids: [] }
      const next = nextPageUrl(body, proxyBaseUrl(target))
      return { status, studyUids: studyUidsOf(body), ...(next && { next: new URL(next).search.slice(1) }) }
    },
    studyFiled: (studyUid) => studyFiled(target.serverInfo.url, studyUid, { fetch: target.upstreamFetch, token: () => getServiceAccountToken() }),
  }
}

/** Audience, policy, client server access, consent, tenant, scopes (with includes and constraints) and compartment; the query carries their narrowing. */
async function authorizeRecordAccess(target: FhirTarget, caller: FhirCaller, req: FhirRequestInput): Promise<FhirAuthorization> {
  if (req.resourcePath && !isPlainFhirPath(req.resourcePath)) {
    return denied(400, operationOutcome('invalid', 'A FHIR path is made of resource types, ids, _ keywords and $ operations only.'))
  }
  const audience = await enforceServerAudience(caller.tokenPayload, target)
  if (!audience.allowed) {
    return { allowed: false, status: audience.status ?? 401, body: audience.body ?? { error: 'invalid_token' }, headers: invalidTokenChallenge(audience) }
  }

  const policy = enforceOperationPolicy({
    resourcePath: req.resourcePath, method: req.method, queryString: req.queryString, tokenPayload: caller.tokenPayload,
  })
  if (!policy.allowed) return denied(policy.status, policy.body)

  const serverAccess = await enforceClientServerAccess(caller.tokenPayload, { identifier: target.serverInfo.identifier, name: target.serverName })
  if (!serverAccess.allowed) return denied(serverAccess.status, serverAccess.body)

  const acCtx = accessContext(target, caller, req)
  const author = await authorRequest(acCtx, req.body)
  if (author?.kind === 'authored') {
    const tenant = enforceTenantIsolation(target.serverInfo, caller.tokenPayload, req.resourcePath, req.method, req.queryString)
    if (!tenant.allowed) return denied(tenant.status, tenant.body)
    const scope = enforceScopeAccess(acCtx)
    if (!scope.allowed) return denied(scope.status, scope.body)
    return { allowed: true, queryString: req.queryString, tenantOrgId: tenant.tenant.organizationId, screenReads: false }
  }
  let screenReads = false
  let perRecord = false
  let operationConsent: Promise<AccessDecision> | undefined
  if (author?.kind === 'retraction') {
    logAuthorAccess(acCtx, author.patientId, author.reference.split('/')[0] ?? null, 'The clinician who added this record marked it entered-in-error')
  } else {
    const consent = await checkConsent(target, caller, req)
    if ('allowed' in consent) return consent
    perRecord = consent.perRecord
    const screenContext = consentScreenContext(target, caller, req.resourcePath, req.method)
    const writeConsent = await enforceWriteConsent(screenContext, () => chartsWritten(acCtx, req.body))
    if (!writeConsent.allowed) return denied(writeConsent.status, { error: writeConsent.error, message: writeConsent.message })
    operationConsent = enforceOperationConsent(screenContext, (type, id) => storedPatients(acCtx, type, id, 'operation consent lookup'))
    if (isRecordReadOperation(req.method, req.resourcePath)) {
      operationConsent.catch(() => undefined)
    } else {
      const decided = await operationConsent
      if (!decided.allowed) return denied(decided.status, { error: decided.error, message: decided.message })
    }
    const custody = await enforceRecordCustody(acCtx, req.body)
    if (!custody.allowed) return denied(custody.status, { error: custody.error, message: custody.message })
    screenReads = custody.screenReads
  }

  const tenant = enforceTenantIsolation(target.serverInfo, caller.tokenPayload, req.resourcePath, req.method, req.queryString)
  if (!tenant.allowed) return denied(tenant.status, tenant.body)
  const screenable = screenableQuery({ tokenPayload: caller.tokenPayload, resourcePath: req.resourcePath, method: req.method, body: req.body, screenConsent: perRecord }, tenant.modifiedQueryString ?? req.queryString)
  if (!screenable.allowed) return denied(screenable.status, screenable.body)
  let queryString = screenable.queryString

  const scope = enforceScopeAccess(acCtx)
  if (!scope.allowed) return denied(scope.status, scope.body)
  const includes = enforceIncludeAccess(caller.tokenPayload, req, target.serverName)
  if (!includes.allowed) return denied(includes.status, includes.body)
  if (scope.scopeConstraints) {
    const capabilities = await getServerCapabilities(target.serverInfo.url, target.serverInfo.identifier)
    const constrained = await enforceScopeConstraints(acCtx, { queryString, body: req.body, headers: req.headers, capabilities }, scope.scopeConstraints)
    if (!constrained.allowed) return denied(constrained.status, constrained.body)
    queryString = constrained.modifiedQueryString ?? queryString
  }

  const role = await enforceRoleBasedFiltering(acCtx, queryString, { body: req.body, headers: req.headers })
  if (!role.allowed) return denied(role.status, role.body)
  if (author?.kind !== 'retraction') {
    const attested = await refusedAttestedChange(target, acCtx, req.body)
    if (attested) return attested
  }
  return {
    allowed: true,
    queryString: role.modifiedQueryString ?? queryString,
    tenantOrgId: tenant.tenant.organizationId,
    screenReads,
    confined: role.confined,
    operationConsent,
    screenConsent: (perRecord || screensConsent(caller.tokenPayload)) && getConsentConfig().enabled && getConsentConfig().mode !== 'disabled',
  }
}

async function refusedAttestedChange(target: FhirTarget, ctx: AccessControlContext, body: string | undefined): Promise<Extract<FhirAuthorization, { allowed: false }> | null> {
  const { url, identifier } = target.serverInfo
  const resourceType = parseFhirPath(ctx.resourcePath, ctx.method).resourceType
  const refused = await attestedRecordRefusal(ctx, getRuntimeAccessControlConfig().roleBasedFiltering, {
    body,
    referenceBase: proxyBaseUrl(target),
    historySupported: async () => isHistorySupported(await getServerCapabilities(url, identifier), resourceType ?? '', true),
  })
  return refused ? denied(refused.status, { error: refused.error, message: refused.message }) : null
}

function notSupported(status: number, diagnostics: string): FhirProxyResult {
  return { status, headers: {}, body: operationOutcome('not-supported', diagnostics) }
}

function strictCapabilityRefusal(capabilities: ServerCapabilities, fhirCtx: FhirRequestContext, req: FhirRequestInput): FhirProxyResult | null {
  const resourceType = fhirCtx.resourceType
  if (!resourceType) return null
  if (!fhirCtx.isOperation && !fhirCtx.isHistory && !isInteractionSupported(capabilities, resourceType, req.method, fhirCtx.hasSearchSemantics)) {
    return notSupported(405, `${req.method} on ${resourceType} is not supported by this FHIR server`)
  }
  if (fhirCtx.isHistory && !isHistorySupported(capabilities, resourceType, fhirCtx.isInstance)) {
    return notSupported(405, `_history on ${resourceType} is not supported by this FHIR server`)
  }
  if (fhirCtx.isOperation && fhirCtx.operationName && !isOperationSupported(capabilities, resourceType, fhirCtx.operationName)) {
    return notSupported(405, `$${fhirCtx.operationName} on ${resourceType} is not supported by this FHIR server`)
  }
  const contentType = req.headers.get('content-type') || ''
  if (req.method === 'PATCH' && contentType && !isPatchFormatSupported(capabilities, contentType)) {
    return notSupported(415, `PATCH content-type '${contentType}' is not supported. Supported: ${[...capabilities.patchFormat].join(', ') || 'none declared'}`)
  }
  return null
}

/** Search parameters access control added to the client's query, which normalisation must not strip. */
export function accessControlParams(original: string, authorized: string): Set<string> {
  const remaining = new Map<string, number>()
  for (const [name, value] of new URLSearchParams(original)) {
    const key = `${name}\u0000${value}`
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const added = new Set<string>()
  for (const [name, value] of new URLSearchParams(authorized)) {
    const key = `${name}\u0000${value}`
    const left = remaining.get(key) ?? 0
    if (left > 0) remaining.set(key, left - 1)
    else added.add(name)
  }
  return added
}

/** Send an authorised request upstream, record who added what it created, and bring the answer back in the proxy's own URLs. */
export async function forwardToUpstream(
  target: FhirTarget,
  caller: FhirCaller,
  req: FhirRequestInput,
  extra: { resourceType?: string; tenantOrgId?: string | null } = {},
): Promise<FhirProxyResult> {
  const serverUrl = target.serverInfo.url
  const upstreamUrl = `${serverUrl}${req.resourcePath ? `/${req.resourcePath}` : ''}${req.queryString}`
  traceFhirResourceType(extra.resourceType)
  const fetchStart = performance.now()
  const resp = await target.upstreamFetch(upstreamUrl, {
    method: req.method,
    headers: req.headers,
    body: ['POST', 'PUT', 'PATCH'].includes(req.method) ? req.body : undefined,
  })
  fhirProxyMetricsLogger.logRequest({
    serverName: target.serverName,
    method: req.method,
    resourcePath: req.resourcePath,
    resourceType: extra.resourceType ?? 'unknown',
    statusCode: resp.status,
    responseTimeMs: Math.round(performance.now() - fetchStart),
    clientId: tokenClientId(caller.tokenPayload),
    actorChain: await tokenActorChain(caller.tokenPayload),
    userId: optionalString(caller.tokenPayload.sub),
    organizationId: extra.tenantOrgId ?? undefined,
    error: resp.status >= 400 ? `HTTP ${resp.status}` : undefined,
  }).catch((error: unknown) => logger.fhir.error('Failed to record FHIR proxy metrics', undefined, error))

  await forgetConsentWrite(req)

  const headers: Record<string, string> = {}
  resp.headers.forEach((v, k) => {
    if (FORWARDED_RESPONSE_HEADER_RE.test(k)) headers[k] = v
  })
  const text = (await resp.text()).replaceAll(serverUrl, proxyBaseUrl(target))
  let body: unknown = text
  if ((resp.headers.get('content-type') || '').includes('json')) {
    try {
      body = withProxyDicomEndpoints(JSON.parse(text), getRuntimeDicomServers())
    } catch {
      logger.fhir.debug('Upstream declared JSON but sent something else', { server: target.serverName, status: resp.status })
    }
  }
  if (req.method === 'POST' || req.method === 'PUT') {
    await recordAuthorship({
      created: createdRecords(resp.status, body, headers.location),
      tokenPayload: caller.tokenPayload,
      serverUrl,
      authHeader: caller.authHeader,
      upstreamFetch: target.upstreamFetch,
      linkedIdentity: linkedIdentityFor(caller.tokenPayload, target.serverInfo, caller.authHeader),
    })
  }
  return { status: resp.status, headers, body }
}

/** Authorise, normalise and proxy one FHIR interaction. */
export async function executeFhirRequest(target: FhirTarget, caller: FhirCaller, req: FhirRequestInput): Promise<FhirProxyResult> {
  const authorization = await authorizeUpToConsent(target, caller, req)
  if (!authorization.allowed) return { status: authorization.status, headers: authorization.headers ?? {}, body: authorization.body }

  const fhirCtx = parseFhirPath(req.resourcePath, req.method)
  const serverInfo = target.serverInfo
  const capabilities = await getServerCapabilities(serverInfo.url, serverInfo.identifier)

  if (req.method === 'POST' && fhirCtx.operationName === ERASE_OPERATION && fhirCtx.resourceType && fhirCtx.resourceId && !fhirCtx.isHistory) {
    const erased = await eraseRecord({
      resourceType: fhirCtx.resourceType,
      resourceId: fhirCtx.resourceId,
      tokenPayload: caller.tokenPayload,
      serverUrl: serverInfo.url,
      authHeader: caller.authHeader,
      upstreamFetch: target.upstreamFetch,
      expungeSupported: isOperationSupported(capabilities, fhirCtx.resourceType, 'expunge'),
      personPatient: (person) => resolveFhirUserForClient(person, true, serverInfo.url, serverInfo.identifier, caller.authHeader),
      eraseStudyImages: (studyUid) => eraseStudyImages(studyUid),
      unsignedOwnRecords: config.fhir.eraseUnsignedOwnRecords,
    })
    return { status: erased.status, headers: {}, body: erased.body }
  }

  if (isAuthoredExport(req.method, req.resourcePath)) {
    const authored = await authoredRecords(accessContext(target, caller, req), authorization.tenantOrgId)
    const body: unknown = JSON.parse(JSON.stringify(authored.body).replaceAll(serverInfo.url, proxyBaseUrl(target)))
    return { status: authored.status, headers: { 'content-type': 'application/fhir+json' }, body }
  }

  let queryString = authorization.queryString
  const responseHeaders: Record<string, string> = {}
  if (capabilities && fhirCtx.resourceType) {
    if (serverInfo.strictCapabilities === true) {
      const refusal = strictCapabilityRefusal(capabilities, fhirCtx, req)
      if (refusal) return refusal
    }
    if (queryString.length > 1) {
      const normResult = normalizeSearchParams(capabilities, fhirCtx.resourceType, queryString)
      const stripped = [...normResult.strippedParams, ...normResult.strippedIncludes]
      if (stripped.length > 0) {
        const needed = accessControlParams(req.queryString, queryString)
        const lost = normResult.strippedParams.filter((p) => needed.has(p))
        if (lost.length > 0) {
          return { status: 403, headers: {}, body: operationOutcome('forbidden', `The upstream server does not declare search parameter ${lost.join(', ')} on ${fhirCtx.resourceType}, which access control needs to confine this search.`) }
        }
        const unfiltered = patientFilters(fhirCtx.resourceType, normResult.strippedParams)
        if (unfiltered.length > 0) {
          return notSupported(400, `The upstream server does not declare search parameter ${unfiltered.join(', ')} on ${fhirCtx.resourceType}. Without it the search would answer with other patients' records.`)
        }
        const normalized = normResult.normalizedParams.toString()
        queryString = normalized ? `?${normalized}` : ''
        logger.fhir.debug('Stripped unsupported search params', {
          server: target.serverName, resourceType: fhirCtx.resourceType, path: req.resourcePath,
          strippedParams: normResult.strippedParams, strippedIncludes: normResult.strippedIncludes,
        })
        responseHeaders['x-proxy-stripped-params'] = stripped.join(',')
      }
    }
  }

  const answering = forwardToUpstream(target, caller, { ...req, queryString }, {
    resourceType: fhirCtx.resourceType || 'unknown',
    tenantOrgId: authorization.tenantOrgId,
  })
  answering.catch(() => undefined)
  const refused = await pendingRefusal(authorization)
  if (refused) return { status: refused.status, headers: {}, body: refused.body }
  const result = await answering
  const confined = confinedAnswer(target, req.resourcePath, result, authorization.confined, fhirCtx.hasSearchSemantics ? fhirCtx.resourceType : null)
  const closedScreened = authorization.screenReads ? await screenClosedRecords({ ...custodyContext(target, caller), referenceBase: proxyBaseUrl(target) }, confined) : confined
  const screened = await screenUnconsentedRecords(
    {
      ...consentScreenContext(target, caller, req.resourcePath, req.method),
      paramNames: searchParamNames(req.resourcePath, req.method, req.queryString, req.body),
      screenConsent: authorization.screenConsent,
      patientLookup: patientLookupOf(new URLSearchParams([...queryParams(req.queryString), ...formParams(req.resourcePath, req.method, req.body)])),
    },
    closedScreened,
  )
  await rememberPages(target, caller, screened.body, {
    screenReads: authorization.screenReads, screenConsent: authorization.screenConsent === true, confined: authorization.confined,
  })
  return { ...result, ...screened, headers: { ...responseHeaders, ...result.headers } }
}

function confinedAnswer(target: FhirTarget, resourcePath: string, result: FhirProxyResult, confinement: AnswerConfinement | undefined, searchedType: string | null): ScreenedAnswer {
  if (!confinement) return result
  const { answer, removed } = confineAnswer(result, confinement, proxyBaseUrl(target), searchedType)
  if (removed === 0) return result
  const enforce = getRuntimeAccessControlConfig().roleBasedFiltering === 'enforce'
  logger.fhir.warn('Records outside the patient compartment taken out of an answer', {
    resourcePath, server: target.serverName, removed, wouldDeny: !enforce,
  })
  return enforce ? answer : result
}

function consentScreenContext(target: FhirTarget, caller: FhirCaller, resourcePath: string, method: string): ConsentScreenContext {
  return {
    tokenPayload: caller.tokenPayload, serverName: target.serverName, serverUrl: target.serverInfo.url,
    referenceBase: proxyBaseUrl(target), authHeader: caller.authHeader, resourcePath, method,
  }
}

function accessContext(target: FhirTarget, caller: FhirCaller, req: Pick<FhirRequestInput, 'resourcePath' | 'method'>): AccessControlContext {
  return { ...custodyContext(target, caller), tokenPayload: caller.tokenPayload, resourcePath: req.resourcePath, method: req.method }
}

function custodyContext(target: FhirTarget, caller: FhirCaller): CustodyContext {
  return {
    serverUrl: target.serverInfo.url, serverId: target.serverInfo.identifier, serverName: target.serverName,
    authHeader: caller.authHeader, upstreamFetch: target.upstreamFetch,
  }
}

export function bundlePageCursors(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('link' in body) || !Array.isArray(body.link)) return []
  const links: unknown[] = body.link
  const cursors: string[] = []
  for (const link of links) {
    if (typeof link !== 'object' || link === null || !('url' in link) || typeof link.url !== 'string' || !URL.canParse(link.url)) continue
    const cursor = new URL(link.url).searchParams.get('_getpages')
    if (cursor) cursors.push(cursor)
  }
  return cursors
}

async function rememberPages(target: FhirTarget, caller: FhirCaller, body: unknown, screening: Omit<PageCursorGrant, 'owner' | 'server'>): Promise<void> {
  const cursors = bundlePageCursors(body)
  if (cursors.length === 0) return
  await pageCursorCache.remember(cursors, { owner: pageCursorOwner(caller.tokenPayload), server: target.serverName, screenReads: screening.screenReads, screenConsent: screening.screenConsent, confined: screening.confined })
}

export async function executeFhirPage(target: FhirTarget, caller: FhirCaller, queryString: string, headers: Headers): Promise<FhirProxyResult> {
  const audience = await enforceServerAudience(caller.tokenPayload, target)
  if (!audience.allowed) {
    return { status: audience.status ?? 401, headers: invalidTokenChallenge(audience), body: audience.body ?? { error: 'invalid_token' } }
  }
  const cursor = new URLSearchParams(queryString).get('_getpages')
  const grant = cursor ? await pageCursorCache.grantFor(cursor) : null
  if (!grant || grant.owner !== pageCursorOwner(caller.tokenPayload) || grant.server !== target.serverName) {
    return { status: 403, headers: {}, body: operationOutcome('forbidden', 'This page is not part of a search this client ran, or it has expired. Run the search again.') }
  }
  const result = await forwardToUpstream(target, caller, { method: 'GET', resourcePath: '', queryString, headers }, { resourceType: 'Bundle' })
  const confined = confinedAnswer(target, '', result, grant.confined, null)
  const closedScreened = grant.screenReads ? await screenClosedRecords({ ...custodyContext(target, caller), referenceBase: proxyBaseUrl(target) }, confined) : confined
  const screened = await screenUnconsentedRecords({ ...consentScreenContext(target, caller, '', 'GET'), screenConsent: grant.screenConsent }, closedScreened)
  await rememberPages(target, caller, screened.body, grant)
  return { ...result, ...screened }
}
