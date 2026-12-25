// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Context } from 'elysia'
import { config } from '@/config'
import { extractBearer } from '@maxhealth.tech/mcp-http/verify'
import { logger } from '@/lib/logger'
import { upstreamAuthHeader } from '@/lib/http-auth'
import { getServiceAccountToken } from '@/lib/service-account'
import { shareConsentStatus } from '@/lib/consent/shl-consent'
import { refusesNewData } from '@/lib/consent/record-custody'
import { getDefaultDicomServer } from '@/lib/dicom-server-config'
import { withProxyDicomEndpoints } from '@/lib/imaging/endpoints'
import { shlSessionStore, type ShareScope, type ShlSession } from '@/lib/shl/session-store'
import {
  isDicomPathAllowed,
  dicomWriteRefusal,
  fhirWriteRefusal,
  scopeFhirRequest,
  isSelectiveScopeActive,
  preScreenSelectiveRequest,
  applySelectiveFilter,
  emptySearchBundle,
  type SelectiveScope,
} from '@/lib/shl/scope'
import { confineToSharedPatient, screenSharedPatientAnswer, type SharedPatient } from '@/lib/shl/patient-scope'
import { shareFilingRefusal, sharedStudyUids, type ShareFiling } from '@/lib/shl/shared-studies'
import { dicomwebPathRefusal, studyUidOf } from '@/lib/dicomweb-access'
import { inspectStowBody } from '@/lib/stow-inspection'
import { claimedStudyUids } from '@/lib/dicom-uid'
import { upstreamFetch } from '@/lib/upstream-fetch'
import { isRecord, parseJson, trimTrailingSlashes, isPlainFhirPath } from '@proxy-smart/guards'

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Whether a request through a share link would change the record rather than read it. */
export function isShlWrite(method: string): boolean {
  return !READ_METHODS.has(method.toUpperCase())
}

/** Whether the shared record refuses uploads, its patient having withdrawn the consent it is held on; null when unknown. */
async function sharedRecordClosed(session: ShlSession): Promise<boolean | null> {
  const token = await getServiceAccountToken().catch(() => null)
  if (!token) return null
  return refusesNewData({
    serverUrl: session.fhirServerUrl,
    serverId: session.fhirServerUrl,
    serverName: 'shl',
    authHeader: `Bearer ${token}`,
    upstreamFetch,
  }, session.patientId)
}

/** True for FHIR/JSON responses we can safely parse and filter. */
function isJsonContentType(contentType: string | null): boolean {
  return !!contentType && /json/i.test(contentType)
}

type SharedAnswer = { body: unknown } | { status: 404 | 502; error: string }

/** A whole-patient share's answer, kept to the shared patient and to what the patient chose to share. */
function sharedAnswer(text: string, contentType: string | null, shared: SharedPatient, selective: SelectiveScope | null): SharedAnswer {
  const parsed = isJsonContentType(contentType) ? parseJson(text) : undefined
  if (parsed === undefined) return { status: 502, error: 'The FHIR server answered in a form the share cannot check' }
  const screened = screenSharedPatientAnswer(parsed, shared)
  if (screened.denied) return { status: 404, error: 'Resource not found or not shared' }
  if (!selective) return { body: screened.body }
  const filtered = applySelectiveFilter(screened.body, selective)
  return filtered.denied ? { status: 404, error: 'Resource not found or not shared' } : { body: filtered.body }
}

/** The studies a share holds, as imaging is filed through it; null when they could not be listed. */
async function shareFiling(shlId: string, session: ShlSession): Promise<ShareFiling | null> {
  const studies = await sharedStudyUids(shlId, {
    patientId: session.patientId,
    fhirServerUrl: session.fhirServerUrl,
    studyInstanceUID: session.studyInstanceUID,
    selective: session.studyInstanceUID ? undefined : sessionSelectiveScope(session),
  })
  return studies && { studies, studyScoped: session.studyInstanceUID !== undefined, fhirServerUrl: session.fhirServerUrl }
}

type FiledBody = { body: string } | { status: number; error: string }

/** The ImagingStudy an upload link files: its patient's, naming only studies the link may add imaging to. */
async function filedImagingStudy(request: Request, shlId: string, session: ShlSession, shared: SharedPatient): Promise<FiledBody> {
  const text = await request.text()
  const resource = parseJson(text)
  if (!isRecord(resource) || resource.resourceType !== 'ImagingStudy' || screenSharedPatientAnswer(resource, shared).denied) {
    return { status: 403, error: 'This link may only file an ImagingStudy of the patient it shares' }
  }
  const filing = await shareFiling(shlId, session)
  if (!filing) return { status: 503, error: 'The studies this link shares could not be checked right now' }
  for (const studyUid of claimedStudyUids(resource)) {
    const refused = await shareFilingRefusal(studyUid, filing)
    if (refused) return { status: refused.status, error: refused.message }
  }
  return { body: text }
}

/** Build the pure SelectiveScope from a session's persisted shareScope (all-empty when absent). */
export function sessionSelectiveScope(session: { shareScope?: ShareScope }): SelectiveScope {
  return {
    excludedTypes: session.shareScope?.excludedTypes ?? [],
    excludedIds: session.shareScope?.excludedIds ?? [],
    excludedObservationCategories: session.shareScope?.excludedObservationCategories ?? [],
  }
}

/**
 * Resolve + authorize an SHL bearer token for the proxy handlers: validates the
 * session token, checks expiry, and confirms the backing consent has not been
 * revoked in the consent portal. A write is also refused once the patient closed
 * the record; reading what they shared goes on. On failure sets the response status
 * and returns `{ error }`; on success returns the session. Shared by the FHIR +
 * DICOMweb proxy handlers so the checks (esp. revocation) live in exactly one place.
 */
export async function authorizeShlBearer(
  headers: Record<string, string | undefined>,
  set: Context['set'],
  { writes }: { writes: boolean },
): Promise<{ shlId: string; session: ShlSession } | { error: string }> {
  const bearerToken = extractBearer(headers.authorization)
  if (!bearerToken) {
    set.status = 401
    return { error: 'Bearer token required' }
  }
  const lookup = await shlSessionStore.getByToken(bearerToken)
  if (!lookup) {
    set.status = 401
    return { error: 'Invalid or expired session token' }
  }
  const { id: shlId, session } = lookup
  if (Date.now() > session.expiresAt) {
    await shlSessionStore.delete(shlId)
    set.status = 410
    return { error: 'Share link has expired' }
  }
  const consentStatus = await shareConsentStatus(shlId, session)
  if (consentStatus === 'revoked') {
    await shlSessionStore.delete(shlId)
    set.status = 410
    return { error: 'Share link has been revoked' }
  }
  if (consentStatus === 'unverifiable') {
    set.status = 503
    return { error: 'Whether this link is still shared could not be checked right now' }
  }
  if (writes) {
    const closed = await sharedRecordClosed(session)
    if (closed !== false) {
      set.status = closed === null ? 503 : 403
      return { error: closed === null ? 'Whether this record accepts uploads could not be checked right now' : 'The patient closed this record, so nothing can be added to it' }
    }
  }
  return { shlId, session }
}

/**
 * What the SHL proxy handlers read off Elysia's context.
 *
 * Both routes are wildcards, so the tail arrives as `params['*']`. Typing this
 * removed an inner `params as Record<string, string>` in each handler that only
 * existed because the parameter itself was `any`.
 */
interface ShlProxyContext {
  request: Request
  params: Record<string, string>
  headers: Record<string, string | undefined>
  set: Context['set']
}

/** A share token opens the share's own DICOMweb route only, which serves the default server. */
function withShareDicomEndpoints(body: unknown): unknown {
  const server = getDefaultDicomServer()
  return server ? withProxyDicomEndpoints(body, [server], () => `${config.baseUrl}/api/shl/dicomweb`) : body
}

export async function shlFhirProxyHandler({ request, params, headers, set }: ShlProxyContext) {
  try {
    const auth = await authorizeShlBearer(headers, set, { writes: isShlWrite(request.method) })
    if ('error' in auth) return auth
    const { shlId, session } = auth
    const sharedPatient = { patientId: session.patientId, serverUrl: session.fhirServerUrl }

    const fhirPath = params['*'] || ''
    if (fhirPath && !isPlainFhirPath(fhirPath.replace(/\/$/, ''))) {
      set.status = 400
      return { error: 'A FHIR path is made of resource types, ids, _ keywords and $ operations only' }
    }

    const url = new URL(request.url)
    // Query string sent upstream. Study-scoped requests may rewrite this to force the scope filter.
    let queryString = url.search

    if (session.studyInstanceUID) {
      // Study-scoped share: default-deny whitelist (Patient self, ImagingStudy search, metadata).
      const decision = scopeFhirRequest(fhirPath, url.search, {
        patientId: session.patientId,
        studyInstanceUID: session.studyInstanceUID,
      })
      if (!decision.allowed) {
        set.status = 403
        return { error: 'Access denied: outside shared study scope' }
      }
      if (decision.rewrittenSearch !== undefined) queryString = decision.rewrittenSearch
    } else {
      const decision = confineToSharedPatient({ method: request.method, fhirPath, search: url.search }, sharedPatient)
      if (!decision.allowed) {
        set.status = 403
        return { error: 'Access denied: outside the shared patient record' }
      }
      if (decision.rewrittenSearch !== undefined) queryString = decision.rewrittenSearch
    }

    const fhirRefusal = fhirWriteRefusal({
      method: request.method,
      fhirPath,
      search: url.search,
      dicomWriteGranted: session.writeScope?.dicom === true,
      attested: session.attestation !== undefined,
    })
    if (fhirRefusal) {
      set.status = fhirRefusal.status
      return { error: fhirRefusal.error }
    }

    // Selective sharing (record/category de-selection) — whole-patient shares only.
    // Study-scoped shares have their own stricter whitelist above.
    const selective = sessionSelectiveScope(session)
    const selectiveActive = !session.studyInstanceUID && isSelectiveScopeActive(selective)
    if (selectiveActive) {
      const pre = preScreenSelectiveRequest(fhirPath, url.search, selective)
      if (pre.action === 'deny') {
        set.status = 404
        set.headers['access-control-allow-origin'] = '*'
        return { error: 'Resource not found or not shared' }
      }
      if (pre.action === 'empty-bundle') {
        set.status = 200
        set.headers['content-type'] = 'application/fhir+json'
        set.headers['access-control-allow-origin'] = '*'
        set.headers['access-control-allow-headers'] = 'Authorization, Content-Type'
        return JSON.stringify(emptySearchBundle())
      }
    }

    const filed = isShlWrite(request.method) ? await filedImagingStudy(request, shlId, session, sharedPatient) : null
    if (filed && 'status' in filed) {
      set.status = filed.status
      return { error: filed.error }
    }

    let serviceToken: string
    try {
      serviceToken = await getServiceAccountToken()
    } catch (tokenError) {
      const msg = tokenError instanceof Error ? tokenError.message : 'Unknown auth error'
      logger.auth.error('SHL service account token failed', { shlId, error: msg })
      set.status = 503
      return { error: `Service account auth unavailable: ${msg}` }
    }

    const targetUrl = `${session.fhirServerUrl}/${fhirPath}${queryString}`

    let resp: Response
    try {
      resp = await upstreamFetch(targetUrl, {
        method: request.method,
        headers: {
          'Accept': 'application/fhir+json',
          'Authorization': `Bearer ${serviceToken}`,
          ...(filed && { 'Content-Type': 'application/fhir+json' }),
        },
        ...(filed && { body: filed.body }),
      })
    } catch (fetchError) {
      const msg = fetchError instanceof Error ? fetchError.message : 'Unknown network error'
      logger.auth.error('SHL FHIR upstream unreachable', { shlId, targetUrl, error: msg })
      set.status = 502
      return { error: `Upstream FHIR server unreachable: ${msg}` }
    }

    set.status = resp.status
    const contentType = resp.headers.get('content-type')
    if (contentType) set.headers['content-type'] = contentType
    set.headers['access-control-allow-origin'] = '*'
    set.headers['access-control-allow-headers'] = 'Authorization, Content-Type'

    logger.auth.debug('SHL FHIR proxy request', {
      shlId,
      method: request.method,
      fhirPath,
      targetUrl,
      status: resp.status,
    })

    const text = await resp.text()
    const proxyBase = `${config.baseUrl}/api/shl/fhir`
    const inShare = (body: unknown) => JSON.stringify(withShareDicomEndpoints(body)).replaceAll(session.fhirServerUrl, proxyBase)
    const parsed = session.studyInstanceUID ? parseJson(text) : undefined
    if (parsed !== undefined && resp.ok && fhirPath !== 'metadata') return inShare(parsed)
    if (!resp.ok || session.studyInstanceUID || fhirPath === 'metadata') return text.replaceAll(session.fhirServerUrl, proxyBase)

    const answer = sharedAnswer(text, contentType, sharedPatient, selectiveActive ? selective : null)
    if ('status' in answer) {
      set.status = answer.status
      return { error: answer.error }
    }
    return inShare(answer.body)
  } catch (error) {
    logger.auth.error('SHL FHIR proxy error', { error })
    set.status = 500
    return { error: 'Internal SHL proxy error' }
  }
}

// ── SHL DICOMweb proxy handler ──────────────────────────────────────────────

export async function shlDicomwebProxyHandler({ request, params, headers, set }: ShlProxyContext) {
  try {
    const auth = await authorizeShlBearer(headers, set, { writes: isShlWrite(request.method) })
    if ('error' in auth) return auth
    const { shlId, session } = auth

    const dicomPathForGuard = params['*'] || ''
    const refusal = dicomWriteRefusal({
      method: request.method,
      dicomPath: dicomPathForGuard,
      dicomWriteGranted: session.writeScope?.dicom === true,
      attested: session.attestation !== undefined,
    })
    if (refusal) {
      set.status = refusal.status
      return { error: refusal.error }
    }

    // Resolve the configured DICOM server
    const dicomServer = getDefaultDicomServer()
    if (!dicomServer) {
      set.status = 501
      return { error: 'DICOMweb proxy is not configured' }
    }

    const dicomPath = params['*'] || ''
    const url = new URL(request.url)

    const malformed = dicomwebPathRefusal(dicomPath, request.method.toUpperCase())
    if (malformed) {
      set.status = malformed.status
      return { error: malformed.message }
    }
    const filing = await shareFiling(shlId, session)
    if (filing === null) {
      set.status = 503
      return { error: 'The studies this link shares could not be checked right now' }
    }
    const decision = isDicomPathAllowed(dicomPath, url.search, filing.studies, request.method)
    if (!decision.allowed) {
      set.status = 403
      return { error: 'Access denied: outside the shared studies' }
    }
    if (decision.emptyResult) {
      set.headers['access-control-allow-origin'] = '*'
      set.headers['content-type'] = 'application/dicom+json'
      return []
    }
    const queryString = decision.rewrittenSearch !== undefined ? decision.rewrittenSearch : url.search
    const targetUrl = `${trimTrailingSlashes(dicomServer.baseUrl)}/${dicomPath}${queryString}`

    // Build upstream headers
    const upstreamHeaders = new Headers()
    const accept = request.headers.get('accept')
    if (accept) upstreamHeaders.set('accept', accept)
    const upstreamAuth = upstreamAuthHeader(dicomServer)
    if (upstreamAuth) upstreamHeaders.set('authorization', upstreamAuth)
    const isWrite = request.method.toUpperCase() === 'POST'
    const requestType = request.headers.get('content-type')
    if (isWrite && requestType) upstreamHeaders.set('content-type', requestType)
    const pathStudy = studyUidOf(`/${dicomPath}`)
    const instances = isWrite
      ? inspectStowBody(request.body, requestType, (studyUid) => shareFilingRefusal(pathStudy && studyUid !== pathStudy ? null : studyUid, filing))
      : null

    let resp: Response
    try {
      resp = await upstreamFetch(targetUrl, {
        method: request.method,
        headers: upstreamHeaders,
        ...(instances ? { body: instances.body, duplex: 'half' } : {}),
      })
    } catch (fetchError) {
      const refused = instances?.refusal()
      if (refused) {
        set.status = refused.status
        return { error: refused.message }
      }
      const msg = fetchError instanceof Error ? fetchError.message : 'Unknown network error'
      logger.auth.error('SHL DICOMweb upstream unreachable', { shlId, targetUrl, error: msg })
      set.status = 502
      return { error: `Upstream DICOMweb server unreachable: ${msg}` }
    }

    set.status = resp.status
    // Forward content-type faithfully (DICOM uses multipart/related, application/dicom+json, etc.)
    const contentType = resp.headers.get('content-type')
    if (contentType) set.headers['content-type'] = contentType
    set.headers['access-control-allow-origin'] = '*'
    set.headers['access-control-allow-headers'] = 'Authorization, Content-Type, Accept'

    logger.auth.debug('SHL DICOMweb proxy request', {
      shlId,
      method: request.method,
      dicomPath,
      targetUrl,
      status: resp.status,
    })

    // Return raw binary/multipart body — no URL rewriting needed for DICOMweb
    return new Response(resp.body, {
      status: resp.status,
      headers: {
        ...(contentType ? { 'content-type': contentType } : {}),
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept',
      },
    })
  } catch (error) {
    logger.auth.error('SHL DICOMweb proxy error', { error })
    set.status = 500
    return { error: 'Internal SHL DICOMweb proxy error' }
  }
}
