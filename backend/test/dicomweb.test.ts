// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'
import { dicomwebRoutes } from '../src/routes/dicomweb'
import { fakeFetch, jsonResponse, stubGlobalFetch } from './helpers/fake-fetch'
import { clearDicomStorageCache } from '../src/lib/dicom-storage'
import { jsonBody } from './helpers/http'
import { ErrorBody } from './helpers/error-body'
import { STOW_CONTENT_TYPE, dicomInstance, stowBody } from './helpers/dicom-instance'

/**
 * DICOMweb proxy route tests.
 *
 * We mock `globalThis.fetch` to simulate upstream PACS responses and
 * `validateToken` via module-level mocking to bypass real JWT validation.
 */

const ORIGINAL_FETCH = globalThis.fetch


// Stub env vars for DICOMweb config
const _ORIGINAL_ENV = { ...process.env }

function setDicomwebEnv(baseUrl = 'http://orthanc:8042/dicom-web') {
  process.env.DICOMWEB_BASE_URL = baseUrl
}

function clearDicomwebEnv() {
  delete process.env.DICOMWEB_BASE_URL
  delete process.env.DICOMWEB_UPSTREAM_AUTH
  delete process.env.DICOMWEB_WADO_ROOT
  delete process.env.DICOMWEB_QIDO_ROOT
  delete process.env.DICOMWEB_TIMEOUT_MS
}

// ---- Token validation mock ----
// We mock the auth module so validateToken resolves without real JWT/Keycloak
let extraClaims: Record<string, unknown> = {}
let admissionAnswer: { allow: boolean; limitBytes?: number; reason?: string } = { allow: true }
const mockValidateToken = mock(async (_token: string): Promise<Record<string, unknown>> => ({
  sub: 'user-1',
  azp: 'patient-portal',
  iss: 'http://localhost:8080/realms/proxy-smart',
  ...extraClaims,
}))

// Use Bun's module mock
mock.module('../src/lib/auth', () => ({
  validateToken: mockValidateToken,
}))

// The route tests cover proxying; FHIR-backed authorization has its own tests (dicomweb-access).
// Study 1.2.3.4 is the one the caller can read.
const READABLE_STUDY = '1.2.3.4'
const FILED_STUDY = '1.2.3.5'
mock.module('../src/routes/dicomweb-access-deps', () => ({
  dicomAccessDeps: {
    mode: () => process.env.ROLE_BASED_FILTERING_MODE ?? 'audit-only',
    searchImagingStudies: async (_auth: string, query: string) => {
      const uid = new URLSearchParams(query).get('identifier')?.replace('urn:oid:', '')
      return { status: 200, studyUids: uid ? (uid === READABLE_STUDY ? [uid] : []) : [READABLE_STUDY] }
    },
    callerIdentity: async () => ({ patientId: 'own-patient', practitioner: false }),
    refusesNewData: async () => false,
    studyFiled: async (uid: string) => uid === FILED_STUDY,
  },
  dicomUploadAdmissionDeps: {
    studiesUploadedBy: async () => [READABLE_STUDY],
    measureFresh: async (uids: string[]) => ({ studies: uids.length, bytes: 900, unmeasuredStudies: 0 }),
    ask: async () => admissionAnswer,
  },
}))

describe('DICOMweb proxy routes', () => {
  beforeEach(() => {
    globalThis.fetch = ORIGINAL_FETCH
    setDicomwebEnv()
    mockValidateToken.mockClear()
  })

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH
    clearDicomwebEnv()
    extraClaims = {}
    admissionAnswer = { allow: true }
    delete process.env.DICOM_UPLOAD_ADMISSION_URL
  })

  // ==================== Auth ====================

  it('returns 401 when no Authorization header is provided', async () => {
    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies'),
    )
    expect(res.status).toBe(401)
    const json: unknown = await res.json()
    expect(json).toHaveProperty('error', 'Authentication required')
  })

  it('returns 501 when DICOMWEB_BASE_URL is not configured', async () => {
    clearDicomwebEnv()
    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )
    expect(res.status).toBe(501)
    const json = await jsonBody(res, ErrorBody)
    expect(json.error).toContain('not configured')
  })

  // ==================== QIDO-RS ====================

  it('GET /dicomweb/studies proxies to upstream PACS', async () => {
    const studies = [{ '0020000D': { Value: ['1.2.3.4'], vr: 'UI' } }]
    stubGlobalFetch(() => jsonResponse(studies))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies?PatientName=Smith', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    const json: unknown = await res.json()
    expect(json).toEqual(studies)

    expect(mockValidateToken).toHaveBeenCalledTimes(1)
  })

  it('refuses a study the caller cannot read through FHIR when filtering is enforced', async () => {
    stubGlobalFetch(() => jsonResponse([{ '0020000E': { Value: ['1.2.3.4.5'], vr: 'UI' } }]))
    process.env.ROLE_BASED_FILTERING_MODE = 'enforce'
    try {
      const res = await dicomwebRoutes.handle(
        new Request('http://localhost/dicomweb/studies/9.9.9.9/series', {
          headers: { authorization: 'Bearer valid-token' },
        }),
      )
      expect(res.status).toBe(403)
    } finally {
      delete process.env.ROLE_BASED_FILTERING_MODE
    }
  })

  it('GET /dicomweb/studies/:studyUID/series proxies correctly', async () => {
    const series = [{ '0020000E': { Value: ['1.2.3.4.5'], vr: 'UI' } }]
    stubGlobalFetch(() => jsonResponse(series))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    const json: unknown = await res.json()
    expect(json).toEqual(series)
  })

  it('GET /dicomweb/studies/:studyUID/series/:seriesUID/instances proxies correctly', async () => {
    const instances = [{ '00080018': { Value: ['1.2.3.4.5.6'], vr: 'UI' } }]
    stubGlobalFetch(() => jsonResponse(instances))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    const json: unknown = await res.json()
    expect(json).toEqual(instances)
  })

  // ==================== WADO-RS Metadata ====================

  it('GET /dicomweb/studies/:studyUID/metadata returns metadata JSON', async () => {
    const metadata = [{ '00080060': { Value: ['CT'], vr: 'CS' } }]
    stubGlobalFetch(() => jsonResponse(metadata))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/metadata', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    const json: unknown = await res.json()
    expect(json).toEqual(metadata)
  })

  it('GET /dicomweb/studies/:studyUID/series/:seriesUID/metadata returns metadata JSON', async () => {
    const metadata = [{ '00080060': { Value: ['MR'], vr: 'CS' } }]
    stubGlobalFetch(() => jsonResponse(metadata))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/metadata', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    const json: unknown = await res.json()
    expect(json).toEqual(metadata)
  })

  // ==================== WADO-RS Binary ====================

  it('GET /dicomweb/studies/:studyUID/rendered returns binary image', async () => {
    const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0])
    stubGlobalFetch(() => new Response(jpegBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/rendered', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    const buf = await res.arrayBuffer()
    expect(buf.byteLength).toBeGreaterThan(0)
  })

  it('GET /dicomweb/studies/:studyUID/thumbnail returns thumbnail image', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47])
    stubGlobalFetch(() => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/thumbnail', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
  })

  // ==================== Instance + Frame level ====================

  it('GET /dicomweb/studies/:studyUID/series/:seriesUID/instances/:sopUID proxies correctly', async () => {
    const dicomBytes = new Uint8Array([0x44, 0x49, 0x43, 0x4D]) // "DICM"
    stubGlobalFetch(() => new Response(dicomBytes, { status: 200, headers: { 'content-type': 'application/dicom' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances/1.2.3.4.5.6', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
  })

  it('keeps every DICOMweb response out of the browser cache, which the app cannot clear', async () => {
    stubGlobalFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'multipart/related' } }))
    for (const path of [
      '/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances/1.2.3.4.5.6/frames/1',
      '/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/metadata',
      '/dicomweb/studies',
    ]) {
      const res = await dicomwebRoutes.handle(new Request(`http://localhost${path}`, { headers: { authorization: 'Bearer valid-token' } }))
      expect(res.headers.get('cache-control')).toBe('private, no-store')
    }
  })

  it('gzips large metadata JSON for a client that accepts it, intact', async () => {
    const metadata = Array.from({ length: 400 }, (_, i) => ({ '00080018': { vr: 'UI', Value: [`1.2.3.${i}`] } }))
    stubGlobalFetch(() => jsonResponse(metadata))
    const url = 'http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/metadata'

    const gzipped = await dicomwebRoutes.handle(new Request(url, { headers: { authorization: 'Bearer valid-token', 'accept-encoding': 'gzip, br' } }))
    expect(gzipped.headers.get('content-encoding')).toBe('gzip')
    expect(gzipped.headers.get('vary')).toContain('Accept-Encoding')
    const body = new Uint8Array(await gzipped.arrayBuffer())
    expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(body)))).toEqual(metadata)

    const plain = await dicomwebRoutes.handle(new Request(url, { headers: { authorization: 'Bearer valid-token' } }))
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(await plain.json()).toEqual(metadata)
  })

  it('GET /dicomweb/studies/.../frames/:frame proxies correctly', async () => {
    const frameData = new Uint8Array([0x00, 0x01, 0x02])
    stubGlobalFetch(() => new Response(frameData, { status: 200, headers: { 'content-type': 'multipart/related' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances/1.2.3.4.5.6/frames/1', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(200)
  })

  // ==================== UID validation ====================

  it('rejects invalid DICOM UIDs in path params', async () => {
    stubGlobalFetch(() => jsonResponse([]))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/not-a-valid-uid/series', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    // Elysia validates params before handler — should fail validation
    expect(res.status).toBeGreaterThanOrEqual(400)
  })

  // ==================== Upstream auth header ====================

  it('attaches upstream auth when DICOMWEB_UPSTREAM_AUTH is set', async () => {
    process.env.DICOMWEB_UPSTREAM_AUTH = 'Basic dGVzdDp0ZXN0'
    let capturedHeaders: Headers | null = null

    globalThis.fetch = fakeFetch((_url, init) => {
      capturedHeaders = init?.headers instanceof Headers ? init.headers : null
      return jsonResponse([])
    })

    await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(capturedHeaders).not.toBeNull()
    expect(capturedHeaders!.get('authorization')).toBe('Basic dGVzdDp0ZXN0')
  })

  // ==================== Error handling ====================

  it('returns 502 when upstream PACS is unreachable', async () => {
    globalThis.fetch = fakeFetch(() => { throw new Error('ECONNREFUSED') })

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )

    expect(res.status).toBe(502)
    const json = await jsonBody(res, ErrorBody)
    expect(json.error).toContain('PACS server is not reachable')
    expect(json.message).toContain('not responding')
  })

  // ==================== Series-level routes ====================

  it('GET /dicomweb/studies/:studyUID/series/:seriesUID/rendered proxies correctly', async () => {
    stubGlobalFetch(() => new Response(new Uint8Array([0xFF]), { status: 200, headers: { 'content-type': 'image/jpeg' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/rendered', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )
    expect(res.status).toBe(200)
  })

  it('GET /dicomweb/studies/:studyUID/series/:seriesUID/thumbnail proxies correctly', async () => {
    stubGlobalFetch(() => new Response(new Uint8Array([0x89]), { status: 200, headers: { 'content-type': 'image/png' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/thumbnail', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )
    expect(res.status).toBe(200)
  })

  // ==================== Instance metadata + rendered + thumbnail ====================

  it('GET /dicomweb/.../instances/:sopUID/metadata proxies correctly', async () => {
    stubGlobalFetch(() => jsonResponse([{ '00080060': { Value: ['CT'], vr: 'CS' } }]))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances/1.2.3.4.5.6/metadata', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )
    expect(res.status).toBe(200)
  })

  it('GET /dicomweb/.../instances/:sopUID/rendered proxies correctly', async () => {
    stubGlobalFetch(() => new Response(new Uint8Array([0xFF, 0xD8]), { status: 200, headers: { 'content-type': 'image/jpeg' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances/1.2.3.4.5.6/rendered', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )
    expect(res.status).toBe(200)
  })

  it('GET /dicomweb/.../instances/:sopUID/thumbnail proxies correctly', async () => {
    stubGlobalFetch(() => new Response(new Uint8Array([0x89, 0x50]), { status: 200, headers: { 'content-type': 'image/png' } }))

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/studies/1.2.3.4/series/1.2.3.4.5/instances/1.2.3.4.5.6/thumbnail', {
        headers: { authorization: 'Bearer valid-token' },
      }),
    )
    expect(res.status).toBe(200)
  })
  // ==================== Storage usage ====================

  it('GET /dicomweb/usage sizes the studies the caller can read through the PACS API', async () => {
    clearDicomStorageCache()
    globalThis.fetch = fakeFetch((url, init) => {
      const path = new URL(url).pathname
      if (path === '/system') return jsonResponse({ ApiVersion: 27 })
      if (path === '/tools/lookup' && init?.body === READABLE_STUDY) return jsonResponse([{ ID: 'abc', Type: 'Study' }])
      if (path === '/studies/abc/statistics') return jsonResponse({ DiskSize: '52428800' })
      return new Response('not found', { status: 404 })
    })

    const res = await dicomwebRoutes.handle(
      new Request('http://localhost/dicomweb/usage', { headers: { authorization: 'Bearer valid-token' } }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ studies: 1, bytes: 52428800, unmeasuredStudies: 0 })
  })

  // ==================== Upload admission ====================

  function withAdmissionService(answer: typeof admissionAnswer) {
    process.env.DICOM_UPLOAD_ADMISSION_URL = 'https://admission.example.com/check'
    extraClaims = { fhirUser: 'Patient/own-patient' }
    admissionAnswer = answer
  }

  function stow(body: BodyInit, headers: Record<string, string> = {}) {
    return new Request('http://localhost/dicomweb/studies', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token', 'content-type': 'multipart/related; type="application/dicom"', ...headers },
      body,
    })
  }

  it('STOW-RS forwards an upload the admission service allows', async () => {
    withAdmissionService({ allow: true, limitBytes: 1000 })
    const calls = stubGlobalFetch(() => jsonResponse({ '00081199': { vr: 'SQ' } }))
    const res = await dicomwebRoutes.handle(stow(new Uint8Array(100)))
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
  })

  it('STOW-RS answers 413 for an upload the admission service refuses, before calling the PACS', async () => {
    withAdmissionService({ allow: false, limitBytes: 1000, reason: 'No storage left' })
    const calls = stubGlobalFetch(() => jsonResponse({}))
    const res = await dicomwebRoutes.handle(stow(new Uint8Array(101), { 'content-length': '101' }))
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({
      error: 'upload_limit_exceeded', message: 'No storage left', usedBytes: 900, limitBytes: 1000, incomingBytes: 101, reason: 'No storage left',
    })
    expect(calls).toHaveLength(0)
  })

  it('STOW-RS cuts off a chunked upload once it passes the limit the service named, with 413', async () => {
    withAdmissionService({ allow: true, limitBytes: 1000 })
    globalThis.fetch = fakeFetch(async (_url, init) => {
      await new Response(init?.body).arrayBuffer()
      return jsonResponse({})
    })
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(60))
        controller.close()
      },
    })
    const res = await dicomwebRoutes.handle(stow(chunked))
    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ error: 'upload_limit_exceeded', usedBytes: 900, limitBytes: 1000, incomingBytes: 120 })
  })

  it('STOW-RS stays unlimited without an admission service', async () => {
    admissionAnswer = { allow: false }
    extraClaims = { fhirUser: 'Patient/own-patient' }
    const calls = stubGlobalFetch(() => jsonResponse({}))
    const res = await dicomwebRoutes.handle(stow(new Uint8Array(5000)))
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
  })

  it('GET /dicomweb/usage requires a token', async () => {
    const res = await dicomwebRoutes.handle(new Request('http://localhost/dicomweb/usage'))
    expect(res.status).toBe(401)
  })

  it('answers a study search with the studies the caller can read only, whatever the PACS returns', async () => {
    process.env.ROLE_BASED_FILTERING_MODE = 'enforce'
    const record = (uid: string) => ({ '0020000D': { vr: 'UI', Value: [uid] } })
    stubGlobalFetch(() => jsonResponse([record(READABLE_STUDY), record('9.9.9')], 200, 'application/dicom+json'))
    const search = (query: string) => dicomwebRoutes.handle(new Request(`http://localhost/dicomweb/studies${query}`, { headers: { authorization: 'Bearer valid-token' } }))
    const res = await search('?ModalitiesInStudy=CT')
    const narrowed = await search('?0020000D=9.9.9')
    delete process.env.ROLE_BASED_FILTERING_MODE
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([record(READABLE_STUDY)])
    expect(await narrowed.json()).toEqual([])
  })

  it('serves an XML study search only when it states no study beyond those the caller can read', async () => {
    process.env.ROLE_BASED_FILTERING_MODE = 'enforce'
    const model = (uid: string) => `<NativeDicomModel><DicomAttribute tag="0020000D" vr="UI" keyword="StudyInstanceUID"><Value number="1">${uid}</Value></DicomAttribute></NativeDicomModel>`
    const answer = async (body: string, type = 'multipart/related; type="application/dicom+xml"; boundary=b') => {
      stubGlobalFetch(() => new Response(body, { status: 200, headers: { 'content-type': type } }))
      const res = await dicomwebRoutes.handle(new Request('http://localhost/dicomweb/studies', { headers: { authorization: 'Bearer valid-token', accept: 'application/dicom+xml' } }))
      return { status: res.status, text: await res.text() }
    }
    const own = await answer(model(READABLE_STUDY))
    const refused = [
      await answer(model(READABLE_STUDY) + model('9.9.9')),
      await answer(`${model(READABLE_STUDY)}<NativeDicomModel><DicomAttribute tag="00100020"><Value number="1">9.9.9</Value></DicomAttribute></NativeDicomModel>`),
      await answer('9.9.9', 'text/plain'),
    ]
    delete process.env.ROLE_BASED_FILTERING_MODE
    expect(own).toEqual({ status: 200, text: model(READABLE_STUDY) })
    for (const res of refused) {
      expect(res.status).toBe(406)
      expect(res.text).not.toContain('9.9.9')
    }
  })

  describe('STOW-RS under enforcement', () => {
    beforeEach(() => {
      process.env.ROLE_BASED_FILTERING_MODE = 'enforce'
      extraClaims = { fhirUser: 'Patient/own-patient', scope: 'openid patient/ImagingStudy.crs' }
    })
    afterEach(() => {
      delete process.env.ROLE_BASED_FILTERING_MODE
      extraClaims = {}
    })

    const pacs = () => {
      const received: number[] = []
      globalThis.fetch = fakeFetch(async (_url, init) => {
        received.push((await new Response(init?.body).arrayBuffer()).byteLength)
        return jsonResponse({})
      })
      return received
    }
    const store = (instances: Uint8Array[]) => dicomwebRoutes.handle(stow(stowBody(instances), { 'content-type': STOW_CONTENT_TYPE }))

    it('stores instances of a readable study and of a new one', async () => {
      const received = pacs()
      const res = await store([dicomInstance({ studyUid: READABLE_STUDY }), dicomInstance({ studyUid: '1.2.3.9' })])
      expect(res.status).toBe(200)
      expect(received).toHaveLength(1)
    })

    it('refuses an upload carrying an instance of a study another record holds', async () => {
      pacs()
      const res = await store([dicomInstance({ studyUid: READABLE_STUDY }), dicomInstance({ studyUid: FILED_STUDY })])
      expect(res.status).toBe(403)
    })

    it('refuses an upload under a grant that cannot create ImagingStudies', async () => {
      extraClaims = { fhirUser: 'Patient/own-patient', scope: 'openid patient/ImagingStudy.rs' }
      const received = pacs()
      expect((await store([dicomInstance({ studyUid: READABLE_STUDY })])).status).toBe(403)
      expect(received).toHaveLength(0)
    })
  })
})
