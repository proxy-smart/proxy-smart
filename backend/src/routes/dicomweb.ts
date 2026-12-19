// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia, t, type Context } from 'elysia'
import { validateToken } from '../lib/auth'
import { getFhirResourceAudiences } from '../lib/token-audience'
import { AuthenticationError, ConfigurationError, extractBearerToken } from '../lib/admin-utils'
import { config } from '../config'
import { getDicomViewerAppClientId } from '../lib/runtime-config'
import { getDefaultDicomServer, getDicomServerById } from '../lib/dicom-server-config'
import { resolveAppLink } from '../lib/client-launch-url'
import { DicomStorageUsage, DicomUploadRefusalResponse, ErrorResponse, PacsStatusResponse, type DicomServerConfigType } from '../schemas'
import { logger } from '../lib/logger'
import { pacsAuthHeader, probePacs, isConnectionRefused } from '../lib/dicom-pacs'
import { authorizeDicomRead, authorizeDicomStore, readableStudies } from '../lib/dicomweb-access'
import { measureStudyStorage } from '../lib/dicom-storage'
import { admitDicomUpload, uploadRefusalBody, UPLOAD_ADMISSION_UNAVAILABLE } from '../lib/dicom-upload-admission'
import { dicomAccessDeps, dicomUploadAdmissionDeps } from './dicomweb-access-deps'
import { upstreamFetch, upstreamRetryAfterSeconds } from '../lib/upstream-fetch'
import { DependencyUnavailableError, isUpstreamTimeout, retryLater } from '../lib/resilience/unavailable'
import { trimTrailingSlashes } from '@proxy-smart/guards'

/**
 * DICOMweb proxy routes
 * 
 * Proxies WADO-RS and QIDO-RS requests to an upstream DICOMweb-enabled PACS
 * (e.g. Orthanc, DCM4CHEE, Google Cloud Healthcare API).
 * 
 * Authentication: Validates the caller's SMART on FHIR bearer token before
 * forwarding. Optionally attaches upstream PACS credentials (Basic auth, etc.).
 * Authorization: lib/dicomweb-access — a study is reachable when the caller can read its
 * ImagingStudy through the FHIR proxy.
 * 
 * Route surface (mirrors the DICOMweb standard):
 *
 * Storage: GET /dicomweb/usage (the caller's readable studies and their PACS bytes)
 *
 * QIDO-RS (query):
 *   GET /dicomweb/studies
 *   GET /dicomweb/studies/:studyUID/series
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/instances
 * 
 * WADO-RS (retrieve):
 *   GET /dicomweb/studies/:studyUID
 *   GET /dicomweb/studies/:studyUID/metadata
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/metadata
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/instances/:sopUID
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/instances/:sopUID/frames/:frame
 *   GET /dicomweb/studies/:studyUID/rendered
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/rendered
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/instances/:sopUID/rendered
 *   GET /dicomweb/studies/:studyUID/thumbnail
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/thumbnail
 *   GET /dicomweb/studies/:studyUID/series/:seriesUID/instances/:sopUID/thumbnail
 */

// UID format: DICOM UIDs are dot-separated numeric strings (1.2.840.10008...)
const UidParam = t.String({ pattern: '^[0-9.]+$', description: 'DICOM UID (dot-separated numeric)' })

const DICOMWEB_CACHE_CONTROL = 'private, no-store'
const STOW_RESPONSES = { 413: DicomUploadRefusalResponse, 503: ErrorResponse }
const COMPRESSIBLE_TYPE = /json|xml/
const MIN_COMPRESS_BYTES = 1024

/** Build upstream URL from the DICOMweb base and the incoming sub-path + query string */
function buildUpstreamUrl(subPath: string, queryString: string, server?: DicomServerConfigType | null): string {
  const resolved = server ?? getDefaultDicomServer()
  const base = resolved?.baseUrl ?? config.dicomweb.baseUrl
  if (!base) throw new ConfigurationError('DICOMweb is not configured (no DICOM server or DICOMWEB_BASE_URL)')
  const normalizedBase = trimTrailingSlashes(base)
  const path = subPath.startsWith('/') ? subPath : `/${subPath}`
  return `${normalizedBase}${path}${queryString}`
}

interface AuthenticatedCaller {
  caller: Record<string, unknown>
  authHeader: string
}

/** DICOM imaging is a FHIR-resource-class endpoint: the token's aud is the FHIR resource server base. */
async function authenticateCaller(request: Request, set: Context['set']): Promise<AuthenticatedCaller | { error: string; details?: { message: string } }> {
  const authHeader = request.headers.get('authorization') || ''
  const token = extractBearerToken({ authorization: authHeader })
  if (!token) {
    set.status = 401
    return { error: 'Authentication required' }
  }
  try {
    return { caller: await validateToken(token, { audience: getFhirResourceAudiences() }), authHeader }
  } catch (err) {
    if (err instanceof AuthenticationError) {
      set.status = 401
      return { error: 'Authentication failed', details: { message: err.message } }
    }
    throw err
  }
}

/** Forward a request to the upstream PACS and stream the response back */
async function proxyDicomWeb(request: Request, subPath: string, set: Context['set'], explicitServer?: DicomServerConfigType | null): Promise<Response | string | object> {
  const server = explicitServer ?? getDefaultDicomServer()
  if (!server && !config.dicomweb.enabled) {
    set.status = 501
    return { error: 'DICOMweb proxy is not configured', message: 'Add a DICOM server or set DICOMWEB_BASE_URL to enable DICOM imaging' }
  }

  const auth = await authenticateCaller(request, set)
  if ('error' in auth) return auth
  const { caller, authHeader } = auth

  // 2) Authorize against the caller's FHIR access to the study
  const requestUrl = new URL(request.url)
  const access = await authorizeDicomRead(caller, authHeader, subPath, requestUrl.search, dicomAccessDeps)
  if (!access.allowed) {
    set.status = access.status
    return { error: access.error, message: access.message }
  }
  if (access.emptyResult) {
    set.headers['content-type'] = 'application/dicom+json'
    return []
  }

  // 3) Build upstream URL
  const target = buildUpstreamUrl(subPath, access.rewrittenQuery ?? requestUrl.search, server)

  // 4) Build upstream headers
  const headers = new Headers()
  // Forward Accept so the PACS can honour content negotiation (e.g. multipart/related, image/jpeg)
  const accept = request.headers.get('accept')
  if (accept) headers.set('accept', accept)

  // Attach upstream PACS auth (runtime server config takes precedence)
  const upstreamAuth = pacsAuthHeader(server)
  if (upstreamAuth) {
    headers.set('authorization', upstreamAuth)
  }

  // 5) Fetch from upstream PACS
  const controller = new AbortController()
  const timeoutMs = server?.timeoutMs ?? config.dicomweb.timeoutMs
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    logger.fhir.debug('DICOMweb proxy →', { target, method: 'GET' })

    const resp = await upstreamFetch(target, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    // Return a raw Response to preserve the exact content-type from the PACS
    // (e.g. application/dicom+json, multipart/related).
    // Returning a plain JS object would let Elysia re-serialize with
    // application/json, breaking Cornerstone3D's WADO-RS metadata parser.
    const buffer = await resp.arrayBuffer()
    const responseHeaders = new Headers()
    for (const h of ['content-type', 'content-disposition', 'etag']) {
      const v = resp.headers.get(h)
      if (v) responseHeaders.set(h, v)
    }
    const vary = ['Origin', 'Accept']
    responseHeaders.set('cache-control', DICOMWEB_CACHE_CONTROL)
    const compress = resp.ok
      && buffer.byteLength >= MIN_COMPRESS_BYTES
      && COMPRESSIBLE_TYPE.test(resp.headers.get('content-type') ?? '')
      && /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '')
    if (compress) {
      vary.push('Accept-Encoding')
      responseHeaders.set('content-encoding', 'gzip')
    }
    responseHeaders.set('vary', vary.join(', '))
    const body = compress ? new Blob([buffer]).stream().pipeThrough(new CompressionStream('gzip')) : buffer
    return new Response(body, {
      status: resp.status,
      headers: responseHeaders,
    })
  } catch (err) {
    if (err instanceof DependencyUnavailableError) {
      retryLater(set, err.retryAfterSeconds)
      return { error: 'PACS server is not reachable', message: err.message }
    }
    if (isUpstreamTimeout(err)) {
      logger.fhir.error('DICOMweb upstream timeout', { target, timeoutMs })
      retryLater(set, upstreamRetryAfterSeconds(), 504)
      return { error: 'DICOMweb upstream timeout' }
    }
    const errMsg = err instanceof Error ? err.message : 'Unknown error'
    const refused = isConnectionRefused(err)
    logger.fhir.error('DICOMweb proxy error', { target, error: errMsg, isConnectionRefused: refused })
    set.status = 502
    return {
      error: refused ? 'PACS server is not reachable' : 'DICOMweb upstream error',
      message: refused ? 'The imaging server (PACS) is not responding. It may be offline or not yet started.' : undefined,
      details: err instanceof Error ? { message: err.message } : undefined,
    }
  } finally {
    clearTimeout(timeout)
  }
}

/** Forward a POST (STOW-RS) request to the upstream PACS, streaming the body through */
async function proxyDicomWebPost(request: Request, subPath: string, set: Context['set'], explicitServer?: DicomServerConfigType | null): Promise<Response | string | object> {
  const server = explicitServer ?? getDefaultDicomServer()
  if (!server && !config.dicomweb.enabled) {
    set.status = 501
    return { error: 'DICOMweb proxy is not configured', message: 'Add a DICOM server or set DICOMWEB_BASE_URL to enable DICOM imaging' }
  }

  const auth = await authenticateCaller(request, set)
  if ('error' in auth) return auth
  const { caller, authHeader } = auth

  const access = await authorizeDicomStore(caller, authHeader, subPath, dicomAccessDeps)
  if (!access.allowed) {
    set.status = access.status
    return { error: access.error, message: access.message }
  }

  const controller = new AbortController()
  const upload = await admitDicomUpload({
    caller, authHeader, subPath, server, body: request.body, contentLength: request.headers.get('content-length'), abort: () => controller.abort(),
  }, dicomUploadAdmissionDeps)
  if (!upload.admitted) {
    set.status = upload.status
    return upload.status === 413 ? uploadRefusalBody(upload.refusal) : UPLOAD_ADMISSION_UNAVAILABLE
  }

  const requestUrl = new URL(request.url)
  const target = buildUpstreamUrl(subPath, requestUrl.search, server)

  const headers = new Headers()
  // STOW-RS requires the Content-Type with boundary for multipart/related
  const contentType = request.headers.get('content-type')
  if (contentType) headers.set('content-type', contentType)
  const accept = request.headers.get('accept')
  if (accept) headers.set('accept', accept)
  const stowAuth = pacsAuthHeader(server)
  if (stowAuth) {
    headers.set('authorization', stowAuth)
  }

  // STOW-RS uploads can be large — use 5× the normal timeout
  const stowTimeoutMs = (server?.timeoutMs ?? config.dicomweb.timeoutMs) * 5
  const timeout = setTimeout(() => controller.abort(), stowTimeoutMs)

  try {
    logger.fhir.info('DICOMweb STOW-RS →', { target })

    const resp = await upstreamFetch(target, {
      method: 'POST',
      headers,
      signal: controller.signal,
      ...{ body: upload.body, duplex: 'half' },
    })

    set.status = resp.status
    const passthroughHeaders = ['content-type', 'content-length', 'etag']
    for (const h of passthroughHeaders) {
      const v = resp.headers.get(h)
      if (v) set.headers = { ...set.headers, [h]: v }
    }

    const respContentType = resp.headers.get('content-type') || ''
    if (respContentType.includes('json') || respContentType.includes('xml')) {
      return new Response(await resp.text(), {
        status: resp.status,
        headers: { 'content-type': respContentType },
      })
    }

    const buffer = await resp.arrayBuffer()
    return new Response(buffer, {
      status: resp.status,
      headers: { 'content-type': respContentType },
    })
  } catch (err) {
    const overrun = upload.overrun()
    if (overrun) {
      set.status = 413
      return uploadRefusalBody(overrun)
    }
    if (err instanceof DependencyUnavailableError) {
      retryLater(set, err.retryAfterSeconds)
      return { error: 'PACS server is not reachable', message: err.message }
    }
    if (isUpstreamTimeout(err)) {
      logger.fhir.error('DICOMweb STOW-RS timeout', { target })
      retryLater(set, upstreamRetryAfterSeconds(), 504)
      return { error: 'DICOMweb upstream timeout (STOW-RS)' }
    }
    const errMsg = err instanceof Error ? err.message : 'Unknown error'
    const refused = isConnectionRefused(err)
    logger.fhir.error('DICOMweb STOW-RS error', { target, error: errMsg, isConnectionRefused: refused })
    set.status = 502
    return {
      error: refused ? 'PACS server is not reachable' : 'DICOMweb upstream error',
      message: refused ? 'The imaging server (PACS) is not responding. It may be offline or not yet started.' : undefined,
      details: err instanceof Error ? { message: err.message } : undefined,
    }
  } finally {
    clearTimeout(timeout)
  }
}

/** PACS storage held by the studies the caller can read. */
async function storageUsage(request: Request, set: Context['set'], server?: DicomServerConfigType | null) {
  const auth = await authenticateCaller(request, set)
  if ('error' in auth) return auth
  const readable = await readableStudies({ tokenPayload: auth.caller, authHeader: auth.authHeader }, dicomAccessDeps)
  if (readable.status !== 200) {
    set.status = readable.status === 401 || readable.status === 403 ? readable.status : 502
    return { error: 'Your imaging studies could not be listed', details: { message: `FHIR answered HTTP ${readable.status}` } }
  }
  return measureStudyStorage(readable.studyUids, server)
}

// ----- Elysia route plugin -----

const dicomwebDetail = (summary: string, description: string) => ({
  summary,
  description,
  tags: ['dicomweb'],
  security: [{ BearerAuth: [] }],
})

export const dicomwebRoutes = new Elysia({ prefix: '/dicomweb', tags: ['dicomweb'] })

  // ==================== Health / Status ====================

  .get('/status', async () => {
    return probePacs()
  }, {
    response: PacsStatusResponse,
    detail: {
      summary: 'PACS Status',
      description: 'Check whether a PACS is configured and reachable. Does not require authentication so the frontend can show appropriate UI before users attempt to upload.',
      tags: ['dicomweb'],
    },
  })

  .get('/usage', async ({ request, set }) => {
    return storageUsage(request, set)
  }, {
    response: { 200: DicomStorageUsage, 401: ErrorResponse, 403: ErrorResponse, 502: ErrorResponse },
    detail: dicomwebDetail('PACS Storage Usage', 'How many imaging studies the caller can read and how much PACS storage they occupy. bytes is null when the PACS cannot report sizes.'),
  })

  // ==================== QIDO-RS (Query) ====================

  .get('/studies', async ({ request, set }) => {
    return proxyDicomWeb(request, '/studies', set)
  }, {
    detail: dicomwebDetail('Search Studies (QIDO-RS)', 'Query for DICOM studies. Supports standard QIDO-RS query parameters (PatientName, PatientID, StudyDate, ModalitiesInStudy, etc.)'),
  })

  .get('/studies/:studyUID/series', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series`, set)
  }, {
    params: t.Object({ studyUID: UidParam }),
    detail: dicomwebDetail('Search Series (QIDO-RS)', 'Query for series within a study'),
  })

  .get('/studies/:studyUID/series/:seriesUID/instances', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam }),
    detail: dicomwebDetail('Search Instances (QIDO-RS)', 'Query for instances within a series'),
  })

  // ==================== WADO-RS (Retrieve) ====================

  // Study-level
  .get('/studies/:studyUID', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}`, set)
  }, {
    params: t.Object({ studyUID: UidParam }),
    detail: dicomwebDetail('Retrieve Study (WADO-RS)', 'Retrieve all instances of a study as multipart DICOM'),
  })

  .get('/studies/:studyUID/metadata', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/metadata`, set)
  }, {
    params: t.Object({ studyUID: UidParam }),
    detail: dicomwebDetail('Study Metadata (WADO-RS)', 'Retrieve DICOM JSON metadata for all instances in a study'),
  })

  .get('/studies/:studyUID/rendered', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/rendered`, set)
  }, {
    params: t.Object({ studyUID: UidParam }),
    detail: dicomwebDetail('Rendered Study (WADO-RS)', 'Retrieve a rendered (JPEG/PNG) representation of a study'),
  })

  .get('/studies/:studyUID/thumbnail', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/thumbnail`, set)
  }, {
    params: t.Object({ studyUID: UidParam }),
    detail: dicomwebDetail('Study Thumbnail (WADO-RS)', 'Retrieve a thumbnail image for a study'),
  })

  // Series-level
  .get('/studies/:studyUID/series/:seriesUID', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam }),
    detail: dicomwebDetail('Retrieve Series (WADO-RS)', 'Retrieve all instances of a series as multipart DICOM'),
  })

  .get('/studies/:studyUID/series/:seriesUID/metadata', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/metadata`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam }),
    detail: dicomwebDetail('Series Metadata (WADO-RS)', 'Retrieve DICOM JSON metadata for all instances in a series'),
  })

  .get('/studies/:studyUID/series/:seriesUID/rendered', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/rendered`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam }),
    detail: dicomwebDetail('Rendered Series (WADO-RS)', 'Retrieve a rendered representation of a series'),
  })

  .get('/studies/:studyUID/series/:seriesUID/thumbnail', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/thumbnail`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam }),
    detail: dicomwebDetail('Series Thumbnail (WADO-RS)', 'Retrieve a thumbnail image for a series'),
  })

  // Instance-level
  .get('/studies/:studyUID/series/:seriesUID/instances/:sopUID', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances/${params.sopUID}`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam, sopUID: UidParam }),
    detail: dicomwebDetail('Retrieve Instance (WADO-RS)', 'Retrieve a single DICOM instance'),
  })

  .get('/studies/:studyUID/series/:seriesUID/instances/:sopUID/metadata', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances/${params.sopUID}/metadata`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam, sopUID: UidParam }),
    detail: dicomwebDetail('Instance Metadata (WADO-RS)', 'Retrieve DICOM JSON metadata for a single instance'),
  })

  .get('/studies/:studyUID/series/:seriesUID/instances/:sopUID/rendered', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances/${params.sopUID}/rendered`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam, sopUID: UidParam }),
    detail: dicomwebDetail('Rendered Instance (WADO-RS)', 'Retrieve a rendered (JPEG/PNG) representation of an instance'),
  })

  .get('/studies/:studyUID/series/:seriesUID/instances/:sopUID/thumbnail', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances/${params.sopUID}/thumbnail`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam, sopUID: UidParam }),
    detail: dicomwebDetail('Instance Thumbnail (WADO-RS)', 'Retrieve a thumbnail image for an instance'),
  })

  // Frame-level
  .get('/studies/:studyUID/series/:seriesUID/instances/:sopUID/frames/:frame', async ({ request, params, set }) => {
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances/${params.sopUID}/frames/${params.frame}`, set)
  }, {
    params: t.Object({
      studyUID: UidParam,
      seriesUID: UidParam,
      sopUID: UidParam,
      frame: t.String({ pattern: '^[0-9,]+$', description: 'Frame number(s), comma-separated for multi-frame' }),
    }),
    detail: dicomwebDetail('Retrieve Frame (WADO-RS)', 'Retrieve specific frame(s) from a multi-frame DICOM instance'),
  })

  // Bulkdata
  .get('/studies/:studyUID/series/:seriesUID/instances/:sopUID/bulkdata/*', async ({ request, params, set }) => {
    const wildcard = params['*'] || ''
    return proxyDicomWeb(request, `/studies/${params.studyUID}/series/${params.seriesUID}/instances/${params.sopUID}/bulkdata/${wildcard}`, set)
  }, {
    params: t.Object({ studyUID: UidParam, seriesUID: UidParam, sopUID: UidParam, '*': t.String() }),
    detail: dicomwebDetail('Retrieve Bulkdata (WADO-RS)', 'Retrieve bulkdata for an instance (e.g. pixel data by tag)'),
  })

  // ==================== STOW-RS (Store) ====================

  .post('/studies', async ({ request, set }) => {
    return proxyDicomWebPost(request, '/studies', set)
  }, {
    response: STOW_RESPONSES,
    detail: dicomwebDetail('Store Instances (STOW-RS)', 'Store DICOM instances via multipart/related POST. Body must be multipart/related with application/dicom parts. 413 when the configured upload admission service refuses it, or a streamed upload passes the limit that service named.'),
  })

  .post('/studies/:studyUID', async ({ request, params, set }) => {
    return proxyDicomWebPost(request, `/studies/${params.studyUID}`, set)
  }, {
    response: STOW_RESPONSES,
    params: t.Object({ studyUID: UidParam }),
    detail: dicomwebDetail('Store Instances in Study (STOW-RS)', 'Store DICOM instances into a specific study via multipart/related POST.'),
  })

  // ==================== Viewer App ====================

  .get('/viewer-app', async ({ set }) => {
    const clientId = getDicomViewerAppClientId()
    if (!clientId) {
      set.status = 404
      return { error: 'No viewer app configured' }
    }

    const app = await resolveAppLink(clientId)
    if (app) return { clientId: app.clientId, name: app.name, launchUrl: app.launchUrl }

    set.status = 404
    return { error: 'Configured viewer app has no launch URL' }
  }, {
    response: {
      200: t.Object({
        clientId: t.String(),
        name: t.String(),
        launchUrl: t.String(),
      }),
      404: t.Object({ error: t.String() }),
    },
    detail: dicomwebDetail('DICOM Viewer App', 'Get the globally configured DICOM viewer SMART app.'),
  })

  // ==================== Server-scoped routes ====================
  //
  // /dicomweb/servers/:serverId/...  routes DICOMweb requests to a specific
  // DICOM server by its config ID (instead of the default server).
  // This enables multi-PACS routing when ImagingStudy.endpoint identifies
  // which PACS holds a particular study.

  .get('/servers/:serverId/status', async ({ params, set }) => {
    const server = getDicomServerById(params.serverId)
    if (!server) {
      set.status = 404
      return { configured: false, reachable: null, message: `DICOM server '${params.serverId}' not found` }
    }
    return probePacs(server)
  }, {
    params: t.Object({ serverId: t.String({ description: 'DICOM server config ID' }) }),
    response: PacsStatusResponse,
    detail: dicomwebDetail('Server-scoped PACS Status', 'Check whether a specific DICOM server is configured and reachable.'),
  })

  .get('/servers/:serverId/usage', async ({ request, params, set }) => {
    const server = getDicomServerById(params.serverId)
    if (!server) {
      set.status = 404
      return { error: 'DICOM server not found', details: { message: `No server with ID '${params.serverId}' is configured` } }
    }
    return storageUsage(request, set, server)
  }, {
    params: t.Object({ serverId: t.String({ description: 'DICOM server config ID' }) }),
    response: { 200: DicomStorageUsage, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 502: ErrorResponse },
    detail: dicomwebDetail('Server-scoped PACS Storage Usage', 'PACS storage the studies a caller can read occupy on a specific DICOM server.'),
  })

  .get('/servers/:serverId/*', async ({ request, params, set }) => {
    const server = getDicomServerById(params.serverId)
    if (!server) {
      set.status = 404
      return { error: 'DICOM server not found', message: `No server with ID '${params.serverId}' is configured` }
    }
    const subPath = `/${params['*'] || ''}`
    return proxyDicomWeb(request, subPath, set, server)
  }, {
    params: t.Object({ serverId: t.String({ description: 'DICOM server config ID' }), '*': t.String() }),
    detail: dicomwebDetail('Server-scoped DICOMweb (GET)', 'Proxy any DICOMweb GET request to a specific DICOM server (QIDO-RS, WADO-RS).'),
  })

  .post('/servers/:serverId/*', async ({ request, params, set }) => {
    const server = getDicomServerById(params.serverId)
    if (!server) {
      set.status = 404
      return { error: 'DICOM server not found', message: `No server with ID '${params.serverId}' is configured` }
    }
    const subPath = `/${params['*'] || ''}`
    return proxyDicomWebPost(request, subPath, set, server)
  }, {
    response: STOW_RESPONSES,
    params: t.Object({ serverId: t.String({ description: 'DICOM server config ID' }), '*': t.String() }),
    detail: dicomwebDetail('Server-scoped STOW-RS (POST)', 'Proxy any DICOMweb POST request to a specific DICOM server (STOW-RS).'),
  })
