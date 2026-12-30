// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** SMART Imaging Access end to end: discovery, study search and image authorization against one FHIR server. */

import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { mockLoggerModule } from './helpers/mock-logger'
import { TEST_BASE_URL, useTestEnv } from './helpers/test-env'

mockLoggerModule()

const PACS = 'http://pacs.internal:8042/dicom-web'
const STUDY = '1.2.3.1'
const SECOND_STUDY = '1.2.3.2'
const study = {
  resourceType: 'ImagingStudy', id: 's1', status: 'available', subject: { reference: 'Patient/p1' },
  identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${STUDY}` }], endpoint: [{ reference: 'Endpoint/e1' }],
}
const endpoint = {
  resourceType: 'Endpoint', id: 'e1', status: 'active', payloadType: [{ text: 'DICOM' }], address: PACS,
  connectionType: { system: 'http://terminology.hl7.org/CodeSystem/endpoint-connection-type', code: 'dicom-wado-rs' },
}
const capabilityStatement = {
  resourceType: 'CapabilityStatement', status: 'active', kind: 'instance', fhirVersion: '4.0.1', format: ['json'],
  rest: [{ mode: 'server', resource: [{
    type: 'ImagingStudy', interaction: [{ code: 'read' }, { code: 'search-type' }], searchInclude: ['ImagingStudy:endpoint'],
    searchParam: ['identifier', 'patient', '_count'].map((name) => ({ name, type: name === 'patient' ? 'reference' : 'token' })),
  }] }],
}
const openidConfiguration = {
  issuer: 'http://keycloak.test/realms/r', grant_types_supported: ['authorization_code'], response_types_supported: ['code'],
  token_endpoint_auth_methods_supported: ['private_key_jwt'],
}

/** How the upstream pages an ImagingStudy search, if it does: HAPI's cursor on the base, or Amazon HealthLake's token on the search. */
let paging: '_getpages' | 'page' | null = null
function pagedStudies(url: URL): Response | null {
  if (!paging) return null
  if (Number(url.searchParams.get('_count') ?? 0) > 100) return Response.json({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'processing' }] }, { status: 400 })
  const second = url.searchParams.has(paging)
  const next = paging === 'page' ? `${url.origin}/fhir/ImagingStudy${url.search}&page=t2` : `${url.origin}/fhir?_getpages=t2&_getpagesoffset=1&_count=100`
  return Response.json({
    resourceType: 'Bundle', type: 'searchset', link: second ? [] : [{ relation: 'next', url: next }],
    entry: [{ resource: second ? { ...study, id: 's2', identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${SECOND_STUDY}` }] } : study }],
  }, { headers: { 'content-type': 'application/fhir+json' } })
}

const upstream = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/openid-configuration')) return Response.json(openidConfiguration)
    if (url.pathname === '/fhir/metadata') return Response.json(capabilityStatement, { headers: { 'content-type': 'application/fhir+json' } })
    const paged = pagedStudies(url)
    if (paged) return paged
    const wanted = url.searchParams.get('identifier')
    const found = !wanted || wanted.includes(STUDY)
    const entry = found ? [{ resource: study }, ...(url.searchParams.has('_include') ? [{ resource: endpoint, search: { mode: 'include' } }] : [])] : []
    return Response.json({ resourceType: 'Bundle', type: 'searchset', entry }, { headers: { 'content-type': 'application/fhir+json' } })
  },
})
afterAll(() => upstream.stop(true))

const server = (identifier: string) => ({
  identifier, name: identifier, url: `http://127.0.0.1:${upstream.port}/fhir`, lastUpdated: 0,
  metadata: { fhirVersion: 'R4', supported: true },
})
const SERVERS = [server('imaging'), server('clinical')]
mockFhirServerStore({
  getDefaultFhirServer: async () => SERVERS[0],
  getServerInfoByName: async (name: string) => SERVERS.find((s) => s.identifier === name) ?? null,
})

const { fhirRoutes } = await import('../src/routes/fhir')
const { dicomAccessDeps } = await import('../src/routes/dicomweb-access-deps')
const { authorizeDicomRead, clearDicomAccessCache, readableStudies } = await import('../src/lib/dicomweb-access')
const { authorizeFhirRequest, createFhirTarget, executeFhirRequest } = await import('../src/lib/fhir-request-pipeline')
const { smartConfigService } = await import('../src/lib/smart-config')
const { config } = await import('../src/config')

const caller = (scope: string) => ({ sub: 'u', jti: scope, scope, patient: 'p1', aud: SERVERS[0].url })

describe('SMART Imaging Access', () => {
  useTestEnv({
    BASE_URL: TEST_BASE_URL,
    KEYCLOAK_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    KEYCLOAK_REALM: 'r',
    DICOMWEB_BASE_URL: PACS,
    SCOPE_ENFORCEMENT_MODE: 'enforce',
    ROLE_BASED_FILTERING_MODE: 'enforce',
    CONSENT_ENABLED: 'false',
    SMART_CAPABILITIES: undefined,
  })

  beforeEach(() => {
    clearDicomAccessCache()
    smartConfigService.clearCache()
  })

  async function discoveredCapabilities(name: string): Promise<unknown> {
    const response = await fhirRoutes.handle(new Request(`${TEST_BASE_URL}/${config.name}/${name}/R4/.well-known/smart-configuration`))
    expect(response.status).toBe(200)
    const document: unknown = await response.json()
    return typeof document === 'object' && document !== null && 'capabilities' in document ? document.capabilities : undefined
  }

  it.serial('is discovered on the FHIR server that decides over the images only', async () => {
    expect(await discoveredCapabilities('imaging')).toContain('smart-imaging-access')
    expect(await discoveredCapabilities('clinical')).not.toContain('smart-imaging-access')
  })

  it.serial('finds a study with the Endpoint that retrieves it through the proxy', async () => {
    const result = await executeFhirRequest(createFhirTarget(SERVERS[0], 'imaging', 'R4'), { tokenPayload: caller('patient/ImagingStudy.rs'), authHeader: 'Bearer t' }, {
      method: 'GET', resourcePath: 'ImagingStudy', queryString: '?patient=p1&_include=ImagingStudy:endpoint', headers: new Headers(),
    })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ entry: [{ resource: { id: 's1' } }, { resource: { id: 'e1', address: `${TEST_BASE_URL}/dicomweb/servers/env-default` } }] })
  })

  it.serial('serves the images to a read scope and refuses them to a search scope', async () => {
    const retrieve = (scope: string, uid = STUDY) => authorizeDicomRead(caller(scope), 'Bearer t', `/studies/${uid}`, '', dicomAccessDeps)
    expect(await retrieve('patient/ImagingStudy.r')).toEqual({ allowed: true })
    expect(await retrieve('patient/ImagingStudy.r', '9.9.9')).toMatchObject({ allowed: false, status: 403 })
    expect(await retrieve('patient/ImagingStudy.s')).toMatchObject({ allowed: false, status: 403 })
  })

  it.serial('files an ImagingStudy naming a study the caller finds, and fails closed when filing cannot be checked', async () => {
    const file = (uid: string) => authorizeFhirRequest(createFhirTarget(SERVERS[0], 'imaging', 'R4'), { tokenPayload: caller('patient/ImagingStudy.crs'), authHeader: 'Bearer t' }, {
      method: 'POST', resourcePath: 'ImagingStudy', queryString: '', headers: new Headers({ 'content-type': 'application/fhir+json' }),
      body: JSON.stringify({ ...study, id: undefined, identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${uid}` }] }),
    })
    expect(await file(STUDY)).toMatchObject({ allowed: true })
    expect(await file('9.9.9')).toMatchObject({ allowed: false, status: 502 })
  })

  it.serial.each(['_getpages', 'page'] as const)('finds the caller\'s studies on every page of an upstream that pages with %s and takes at most 100 a page', async (style) => {
    paging = style
    try {
      const found = await readableStudies({ tokenPayload: caller('patient/ImagingStudy.rs'), authHeader: 'Bearer t' }, dicomAccessDeps)
      expect(found).toEqual({ status: 200, studyUids: [STUDY, SECOND_STUDY] })
    } finally {
      paging = null
    }
  })
})
