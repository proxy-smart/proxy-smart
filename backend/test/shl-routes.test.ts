// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { Elysia } from 'elysia'
import { decryptSHLFile } from 'kill-the-clipboard'
import { z } from 'zod'
import { signTestToken } from './helpers/jwt-test-keys'
import { config } from '../src/config'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'
import { BASE_TEST_ENV, TEST_BASE_URL, testRequest, useSuiteEnv } from './helpers/test-env'
import { ErrorBody } from './helpers/error-body'
import { jsonBody } from './helpers/http'
import { STOW_CONTENT_TYPE, dicomInstance, stowBody } from './helpers/dicom-instance'

const FHIR = 'http://fhir.test/fhir'
const nativeFetch = globalThis.fetch
const PASSCODE = 'correct-horse'
const SIGNATURE = 'data:image/png;base64,AAAA'
const MINUTE = 60_000

let defaultServer: { url: string; identifier: string } | null = { url: FHIR, identifier: 'hapi' }
mockFhirServerStore({ getDefaultFhirServer: async () => defaultServer })

const { shlRoutes } = await import('../src/routes/api/shl')
const api = new Elysia({ prefix: '/api' }).use(shlRoutes)

const PACS = 'http://pacs.internal:8042/dicom-web'
const STUDY_UID = '1.2.3.1'
const SHARED_STUDY = {
  resourceType: 'ImagingStudy', id: 's1', status: 'available', subject: { reference: 'Patient/p1' },
  identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${STUDY_UID}` }],
  contained: [{ resourceType: 'Endpoint', id: 'e1', connectionType: { code: 'dicom-wado-rs' }, address: PACS }],
}

/** A study another patient's ImagingStudy names. */
const FOREIGN_STUDY = '1.2.3.66'
const NEW_STUDY = '1.2.3.77'
const writes: Array<{ url: string; method: string; body: string }> = []

const revokedShares = new Set<string>()
const auditEvents: string[] = []
const shortened: string[] = []

function upstream(url: string, init?: RequestInit): Response {
  const { pathname, searchParams } = new URL(url)
  if (pathname.endsWith('/protocol/openid-connect/token')) return jsonResponse({ access_token: 'service-token', expires_in: 300 })
  if (pathname === '/api/shorten') {
    shortened.push(String(init?.body))
    return jsonResponse({ short_url: 'http://short.test/x' })
  }
  if (pathname === '/fhir/AuditEvent') {
    auditEvents.push(String(init?.body))
    return jsonResponse({ resourceType: 'AuditEvent', id: 'a1' }, 201)
  }
  if (pathname === '/fhir/ImagingStudy' && searchParams.get('_summary') === 'count') {
    const filed = [STUDY_UID, FOREIGN_STUDY].some((uid) => searchParams.get('identifier')?.includes(uid))
    return jsonResponse({ resourceType: 'Bundle', type: 'searchset', total: filed ? 1 : 0 })
  }
  if (pathname === '/fhir/ImagingStudy' && init?.method === 'PUT') return jsonResponse({ ...JSON.parse(String(init.body)), id: 'filed' }, 201)
  if (pathname === '/fhir/ImagingStudy') return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: SHARED_STUDY }] })
  if (pathname === '/dicom-web/studies') return jsonResponse({ '00081199': { vr: 'SQ' } })
  if (pathname !== '/fhir/Consent') return new Response('Not Found', { status: 404 })
  if (init?.method === 'POST') return jsonResponse({ resourceType: 'Consent', id: 'c1' }, 201)
  const shlId = searchParams.get('identifier')?.split('|').pop() ?? ''
  const status = revokedShares.has(shlId) ? 'inactive' : 'active'
  const entry = [{ resource: { resourceType: 'Consent', status, patient: { reference: searchParams.get('patient') } } }]
  return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry })
}

const CreatedShare = z.object({ shlinkPayload: z.string(), viewerUrl: z.string(), shortUrl: z.string().optional(), expiresAt: z.iso.datetime() })
const ShortenRequest = z.object({ url: z.string(), expires_at: z.iso.datetime() })
const LinkPayload = z.object({ url: z.url(), key: z.string(), exp: z.number(), flag: z.string().optional(), label: z.string().optional() })
const Manifest = z.object({ files: z.tuple([z.object({ contentType: z.literal('application/smart-api-access'), embedded: z.string() })]) })
const AccessDocument = z.object({
  access_token: z.string(),
  patient: z.string(),
  aud: z.string(),
  expires_in: z.number(),
})
const RemainingAttempts = z.object({ remainingAttempts: z.number() })
const Attested = z.object({ name: z.string(), nameSource: z.string(), signedAt: z.iso.datetime() })

type Link = z.infer<typeof LinkPayload>

function post(path: string, body: Record<string, unknown>, token?: string): Promise<Response> {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (token) headers.set('authorization', `Bearer ${token}`)
  return api.handle(testRequest(path, { method: 'POST', headers, body: JSON.stringify(body) }))
}

const tokenOf = (extra: Record<string, unknown>) => signTestToken({ aud: `${config.baseUrl}/${config.name}/`, extra })
const patientToken = (scope = 'openid fhirUser patient/*.cruds') => tokenOf({ patient: 'p1', fhirUser: 'Patient/p1', scope })

const create = (body: Record<string, unknown> = {}) => post('/api/shl', body, patientToken())

async function minted(body: Record<string, unknown> = {}): Promise<{ link: Link; expiresAt: number }> {
  const res = await create(body)
  expect(res.status).toBe(200)
  const created = await jsonBody(res, CreatedShare)
  const link = LinkPayload.parse(JSON.parse(Buffer.from(created.shlinkPayload, 'base64url').toString('utf8')))
  return { link, expiresAt: Date.parse(created.expiresAt) }
}

const open = (link: Link, body: Record<string, unknown> = {}) => post(new URL(link.url).pathname, { recipient: 'Clinic', ...body })

const idOf = (link: Link) => new URL(link.url).pathname.split('/').pop() ?? ''

async function accessDocument(link: Link, body: Record<string, unknown> = {}): Promise<z.infer<typeof AccessDocument>> {
  const res = await open(link, body)
  expect(res.status).toBe(200)
  const { files: [file] } = await jsonBody(res, Manifest)
  const { content } = await decryptSHLFile({ jwe: file.embedded, key: link.key })
  return AccessDocument.parse(JSON.parse(content))
}

async function sessionToken(link: Link): Promise<string> {
  return (await accessDocument(link)).access_token
}

describe('SMART Health Link routes', () => {
  useSuiteEnv({ ...BASE_TEST_ENV, SHL_EXCHANGE_CLIENT_SECRET: 'shl-secret', URL_SHORTENER_BASE: 'http://short.test', URL_SHORTENER_ENABLED: undefined, DICOMWEB_BASE_URL: PACS })

  beforeAll(() => {
    globalThis.fetch = fakeFetch(async (url, init) => {
      if (init?.method === 'POST' || init?.method === 'PUT') {
        writes.push({ url, method: init.method, body: init.body ? await new Response(init.body).text() : '' })
      }
      return upstream(url, init)
    })
  })

  afterEach(() => {
    setSystemTime()
    defaultServer = { url: FHIR, identifier: 'hapi' }
  })

  describe('creating a link', () => {
    async function lifetimeMinutes(body: Record<string, unknown>): Promise<number> {
      const now = Date.now()
      setSystemTime(new Date(now))
      const res = await create(body)
      expect(res.status).toBe(200)
      return (Date.parse((await jsonBody(res, CreatedShare)).expiresAt) - now) / MINUTE
    }

    it.serial('needs a valid token that names a patient', async () => {
      expect((await post('/api/shl', {})).status).toBe(401)
      expect((await post('/api/shl', {}, 'not-a-jwt')).status).toBe(401)
    })

    it.serial('is minted only by the patient themself, never on a patient in context alone', async () => {
      expect((await post('/api/shl', {}, tokenOf({ patient: 'p1', scope: 'openid patient/*.rs' }))).status).toBe(403)
      expect((await post('/api/shl', {}, tokenOf({ patient: 'p1', fhirUser: 'Practitioner/dr', scope: 'openid fhirUser patient/*.rs' }))).status).toBe(403)
    })

    it.serial('needs scopes that grant, unconstrained, everything the link hands on', async () => {
      for (const scope of ['openid fhirUser', 'openid fhirUser patient/Observation.rs', 'openid fhirUser patient/*.rs?category=laboratory', 'openid fhirUser patient/*.r']) {
        expect((await post('/api/shl', {}, patientToken(scope))).status, scope).toBe(403)
      }
      const study = { studyInstanceUID: STUDY_UID }
      expect((await post('/api/shl', study, patientToken('openid fhirUser patient/ImagingStudy.rs'))).status).toBe(403)
      expect((await post('/api/shl', study, patientToken('openid fhirUser patient/ImagingStudy.rs patient/Patient.rs'))).status).toBe(200)
      expect((await post('/api/shl', {}, patientToken('openid fhirUser patient/*.rs'))).status).toBe(200)
      expect((await post('/api/shl', { writeScope: { dicom: true } }, patientToken('openid fhirUser patient/*.rs'))).status).toBe(403)
      expect((await post('/api/shl', { writeScope: { dicom: true } }, patientToken('openid fhirUser patient/*.rs patient/ImagingStudy.cu'))).status).toBe(200)
    })

    it.serial('lasts an hour unless asked otherwise', async () => {
      expect(await lifetimeMinutes({})).toBe(60)
      expect(await lifetimeMinutes({ expiresInMinutes: 240 })).toBe(240)
    })

    it.serial('never lasts longer than 72 hours', async () => {
      expect(await lifetimeMinutes({ expiresInMinutes: 4320 })).toBe(4320)
      expect(await lifetimeMinutes({ expiresInMinutes: 99_999 })).toBe(4320)
    })

    it.serial('refuses a lifetime below one minute', async () => {
      expect(await lifetimeMinutes({ expiresInMinutes: 1 })).toBe(1)
      for (const expiresInMinutes of [0, -100]) {
        expect((await create({ expiresInMinutes })).status).toBe(422)
      }
    })

    it.serial('puts the same expiry, the label and the passcode flag into the link', async () => {
      const { link, expiresAt } = await minted({ label: 'Cardiology', passcode: PASSCODE })
      expect(link.exp).toBe(Math.floor(expiresAt / 1000))
      expect(link.label).toBe('Cardiology')
      expect(link.flag).toBe('P')
    })

    it.serial('shortens the viewer address on request, with the expiry of the link', async () => {
      const created = await jsonBody(await create({ shortenUrl: true }), CreatedShare)
      expect(created.shortUrl).toBe('http://short.test/x')
      expect(shortened.map((body) => ShortenRequest.parse(JSON.parse(body)))).toEqual([{ url: created.viewerUrl, expires_at: created.expiresAt }])
    })

    it.serial('answers 503 while no FHIR server is configured', async () => {
      defaultServer = null
      expect((await create()).status).toBe(503)
    })
  })

  describe('opening a link', () => {
    it.serial('hands out an encrypted access document for the patient and records the open', async () => {
      const { link, expiresAt } = await minted()
      const access = await accessDocument(link)
      expect(access.patient).toBe('p1')
      expect(access.aud).toBe(`${TEST_BASE_URL}/api/shl/fhir`)
      expect(Math.abs(Date.now() + access.expires_in * 1000 - expiresAt)).toBeLessThan(MINUTE)
      expect(auditEvents.filter((event) => event.includes(idOf(link)))).toHaveLength(1)
    })

    it.serial('answers 404 for a link it never issued', async () => {
      const res = await post('/api/shl/some-key/unknown-id', {})
      expect(res.status).toBe(404)
      expect((await jsonBody(res, ErrorBody)).error).not.toBe('')
    })

    it.serial('answers 404 once the link has expired', async () => {
      const { link, expiresAt } = await minted({ expiresInMinutes: 5 })
      setSystemTime(new Date(expiresAt - 1000))
      expect((await open(link)).status).toBe(200)
      setSystemTime(new Date(expiresAt + 1000))
      expect((await open(link)).status).toBe(404)
    })

    it.serial('answers 404 once the patient has withdrawn the share', async () => {
      const { link } = await minted()
      revokedShares.add(idOf(link))
      expect((await open(link)).status).toBe(404)
    })

    it.serial('counts down on a wrong passcode and opens with the right one', async () => {
      const { link } = await minted({ passcode: PASSCODE })
      const missing = await open(link)
      expect(missing.status).toBe(401)
      const { remainingAttempts } = await jsonBody(missing, RemainingAttempts)

      const wrong = await open(link, { passcode: 'battery-staple' })
      expect(wrong.status).toBe(401)
      expect((await jsonBody(wrong, RemainingAttempts)).remainingAttempts).toBe(remainingAttempts - 1)

      expect((await accessDocument(link, { passcode: PASSCODE })).patient).toBe('p1')
    })
  })

  describe('reading the shared studies', () => {
    it.serial('names the DICOMweb route the share token opens, for a whole record and for one study', async () => {
      for (const scope of [{}, { studyInstanceUID: STUDY_UID }]) {
        const token = await sessionToken((await minted(scope)).link)
        const res = await api.handle(testRequest('/api/shl/fhir/ImagingStudy?patient=p1', { headers: { authorization: `Bearer ${token}` } }))
        expect(res.status).toBe(200)
        const answer = await res.text()
        expect(answer).toContain(`${TEST_BASE_URL}/api/shl/dicomweb`)
        expect(answer).not.toContain('pacs.internal')
      }
    })
  })

  describe('signing before an upload', () => {
    const attest = (token: string | undefined, body: Record<string, unknown> = {}) =>
      post('/api/shl/attest', { signature: SIGNATURE, ...body }, token)
    const uploadLink = (body: Record<string, unknown> = {}) => minted({ writeScope: { dicom: true }, ...body })

    it.serial('needs the token of an open link', async () => {
      expect((await attest(undefined, { name: 'Dr. Example' })).status).toBe(401)
      expect((await attest('unknown-token', { name: 'Dr. Example' })).status).toBe(401)
    })

    it.serial('is refused on a read-only link', async () => {
      const { link } = await minted()
      expect((await attest(await sessionToken(link), { name: 'Dr. Example' })).status).toBe(403)
    })

    it.serial('needs a drawn signature and a name', async () => {
      const token = await sessionToken((await uploadLink()).link)
      expect((await attest(token, { name: 'Dr. Example', signature: 'Dr. Example' })).status).toBe(400)
      expect((await attest(token, { name: '  ' })).status).toBe(400)
    })

    it.serial('takes the signer once', async () => {
      const token = await sessionToken((await uploadLink()).link)
      const res = await attest(token, { name: 'Dr. Example' })
      expect(res.status).toBe(200)
      expect(await jsonBody(res, Attested)).toMatchObject({ name: 'Dr. Example', nameSource: 'recipient' })
      expect((await attest(token, { name: 'Dr. Other' })).status).toBe(409)
    })

    it.serial('keeps the name the patient chose', async () => {
      const token = await sessionToken((await uploadLink({ recipientName: 'Dr. Chosen' })).link)
      const res = await attest(token, { name: 'Dr. Other' })
      expect(res.status).toBe(200)
      expect(await jsonBody(res, Attested)).toMatchObject({ name: 'Dr. Chosen', nameSource: 'patient' })
    })

    it.serial('answers 410 once the link has expired or was withdrawn', async () => {
      const expired = await uploadLink({ expiresInMinutes: 5 })
      const expiredToken = await sessionToken(expired.link)
      setSystemTime(new Date(expired.expiresAt + 1000))
      expect((await attest(expiredToken, { name: 'Dr. Example' })).status).toBe(410)
      setSystemTime()

      const { link } = await uploadLink()
      const token = await sessionToken(link)
      revokedShares.add(idOf(link))
      setSystemTime(new Date(Date.now() + MINUTE))
      expect((await attest(token, { name: 'Dr. Example' })).status).toBe(410)
    })
  })

  describe('uploading through a link', () => {
    const signedUploadLink = async (body: Record<string, unknown> = {}) => {
      const token = await sessionToken((await minted({ writeScope: { dicom: true }, ...body })).link)
      expect((await post('/api/shl/attest', { signature: SIGNATURE, name: 'Dr. Example' }, token)).status).toBe(200)
      return token
    }
    const stow = (token: string, instances: Uint8Array[], path = '/api/shl/dicomweb/studies') =>
      api.handle(testRequest(path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': STOW_CONTENT_TYPE }, body: stowBody(instances) }))
    const file = (token: string, study: Record<string, unknown>, uid = NEW_STUDY) =>
      api.handle(testRequest(`/api/shl/fhir/ImagingStudy?identifier=urn:oid:${uid}`, {
        method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/fhir+json' }, body: JSON.stringify(study),
      }))
    const pacsWrites = () => writes.filter((write) => write.url.startsWith(PACS))
    const imagingStudy = (patient: string, uid: string) => ({
      resourceType: 'ImagingStudy', status: 'available', subject: { reference: `Patient/${patient}` }, identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${uid}` }],
    })

    it.serial('routes an upload at studies to the share proxy on a running server, not to the manifest', async () => {
      const server = new Elysia().use(api).listen(0)
      try {
        const res = await nativeFetch(`http://localhost:${server.server?.port}/api/shl/dicomweb/studies`, {
          method: 'POST', headers: { authorization: 'Bearer unknown-token', 'content-type': STOW_CONTENT_TYPE }, body: stowBody([dicomInstance({ studyUid: NEW_STUDY })]),
        })
        expect(res.status).toBe(401)
      } finally {
        await server.stop(true)
      }
    })

    it.serial('reaches the PACS at studies with instances of shared and of new studies', async () => {
      const token = await signedUploadLink()
      writes.length = 0
      const res = await stow(token, [dicomInstance({ studyUid: STUDY_UID }), dicomInstance({ studyUid: NEW_STUDY })])
      expect(res.status).toBe(200)
      expect(pacsWrites()).toHaveLength(1)
      expect(new TextEncoder().encode(pacsWrites()[0].body).length).toBeGreaterThan(0)
    })

    it.serial('refuses an instance of a study another patient\'s record holds, and a study-scoped link any other study', async () => {
      const token = await signedUploadLink()
      writes.length = 0
      expect((await stow(token, [dicomInstance({ studyUid: NEW_STUDY }), dicomInstance({ studyUid: FOREIGN_STUDY })])).status).toBe(403)
      expect((await stow(token, [dicomInstance({ studyUid: NEW_STUDY })], `/api/shl/dicomweb/studies/${STUDY_UID}`)).status).toBe(403)
      const scoped = await signedUploadLink({ studyInstanceUID: STUDY_UID })
      expect((await stow(scoped, [dicomInstance({ studyUid: NEW_STUDY })])).status).toBe(403)
      expect((await stow(scoped, [dicomInstance({ studyUid: STUDY_UID })])).status).toBe(200)
    })

    it.serial('files an ImagingStudy of the shared patient with its body, and refuses one of another patient or of a study it may not add to', async () => {
      const token = await signedUploadLink()
      writes.length = 0
      expect((await file(token, imagingStudy('p1', NEW_STUDY))).status).toBe(201)
      expect(writes.find((write) => write.method === 'PUT')?.body).toContain(NEW_STUDY)
      expect((await file(token, imagingStudy('p2', NEW_STUDY))).status).toBe(403)
      expect((await file(token, imagingStudy('p1', FOREIGN_STUDY), FOREIGN_STUDY)).status).toBe(403)
      expect((await file(token, { resourceType: 'Observation', subject: { reference: 'Patient/p1' } })).status).toBe(403)
      expect(writes.filter((write) => write.method === 'PUT')).toHaveLength(1)
    })
  })
})
