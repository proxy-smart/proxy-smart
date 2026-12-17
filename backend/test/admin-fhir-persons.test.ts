// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock } from 'bun:test'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { z } from 'zod'
import { requireRecord } from '@proxy-smart/guards'
import { fhirAudienceBinding } from '../src/lib/fhir-audience-binding'
import { jsonBody } from './helpers/http'

const HAPI = {
  identifier: 'hapi',
  name: 'HAPI FHIR',
  url: 'http://hapi-fhir:8080/fhir',
  metadata: { fhirVersion: 'R4', serverName: 'HAPI FHIR', serverVersion: '8.6.5', supported: true },
  lastUpdated: 0,
}

const WithId = z.object({ id: z.string() })

interface UpstreamCall { url: string; method: string; authorization: string | null; ifMatch: string | null; body: unknown }
const calls: UpstreamCall[] = []
const answers: Array<(call: UpstreamCall) => Response | undefined> = []
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/fhir+json', ...headers } })

mockFhirServerStore({
  getServerInfoByName: async (name: string) => (name === 'hapi' ? HAPI : null),
})
mock.module('@/lib/service-account', () => ({
  SHL_READ_SCOPE: 'read-scope',
  SHL_WRITE_SCOPE: 'write-scope',
  serviceAccountFhirHeaders: async (scope = 'read-scope') => ({ Accept: 'application/fhir+json', Authorization: `Bearer service-${scope}` }),
}))
mock.module('@/lib/upstream-fetch', () => ({
  upstreamFetch: async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    const call: UpstreamCall = {
      url,
      method: init.method ?? 'GET',
      authorization: headers.get('authorization'),
      ifMatch: headers.get('if-match'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    for (const answer of answers) {
      const res = answer(call)
      if (res) return res
    }
    return json({ resourceType: 'OperationOutcome' }, 404)
  },
}))

const { fhirPersonsRoutes } = await import('../src/routes/admin/fhir-persons')

const send = (method: string, path: string, body?: unknown) =>
  fhirPersonsRoutes.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { authorization: 'Bearer admin-token', ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }))

const person = (id: string, extra: Record<string, unknown> = {}) => ({
  resourceType: 'Person',
  id,
  name: [{ family: 'Doe', given: ['Jane'] }],
  ...extra,
})

describe('the admin console token on the FHIR proxy', () => {
  it('is not bound to a FHIR server, so the proxy refuses the Person calls the console used to make', async () => {
    const binding = await fhirAudienceBinding(
      ['kc-admin-api', 'account'],
      ['http://localhost/proxy/hapi/R4', HAPI.url],
      { audienceFor: async () => 'fhir-hapi' },
    )
    expect(binding.bound).toBe(false)
  })
})

describe('/admin/fhir-persons', () => {
  it('searches Persons on the named server with the service account, across pages', async () => {
    answers.push((call) => {
      if (!call.url.startsWith(`${HAPI.url}/Person?`)) return undefined
      return json({
        resourceType: 'Bundle',
        entry: [{ resource: person('p1') }],
        link: [{ relation: 'next', url: `${HAPI.url}?_getpages=abc` }],
      })
    }, (call) => call.url === `${HAPI.url}?_getpages=abc`
      ? json({ resourceType: 'Bundle', entry: [{ resource: person('p2') }], link: [{ relation: 'next', url: 'https://elsewhere.test/fhir?page=3' }] })
      : undefined)

    const res = await send('GET', '/fhir-persons/hapi?name=Doe&email=jane@example.org')
    expect(res.status).toBe(200)
    expect((await jsonBody(res, z.array(WithId))).map((p) => p.id)).toEqual(['p1', 'p2'])

    const search = calls.find((call) => call.url.startsWith(`${HAPI.url}/Person?`))
    expect(search?.authorization).toBe('Bearer service-read-scope')
    expect(new URL(search?.url ?? '').searchParams.get('telecom')).toBe('email|jane@example.org')
    expect(calls.some((call) => call.url.startsWith('https://elsewhere.test'))).toBe(false)
  })

  it('reads one Person with its links', async () => {
    answers.push((call) => call.url === `${HAPI.url}/Person/p3`
      ? json(person('p3', { link: [{ target: { reference: 'Patient/pat-1' }, assurance: 'level2' }] }))
      : undefined)

    const res = await send('GET', '/fhir-persons/hapi/p3')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 'p3', link: [{ target: { reference: 'Patient/pat-1' }, assurance: 'level2' }] })
  })

  it('creates a Person with the write scope', async () => {
    answers.push((call) => call.method === 'POST' && call.url === `${HAPI.url}/Person`
      ? json({ ...requireRecord(call.body, 'Person body'), id: 'new-1' }, 201)
      : undefined)

    const res = await send('POST', '/fhir-persons/hapi', { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.org' })
    expect(res.status).toBe(201)
    expect((await jsonBody(res, WithId)).id).toBe('new-1')

    const created = calls.find((call) => call.method === 'POST')
    expect(created?.authorization).toBe('Bearer service-write-scope')
    expect(created?.body).toMatchObject({
      resourceType: 'Person',
      active: true,
      name: [{ family: 'Doe', given: ['Jane'] }],
      telecom: [{ system: 'email', value: 'jane@example.org' }],
    })
  })

  it('replaces the links of a Person, guarded by the version it read', async () => {
    answers.push(
      (call) => call.method === 'GET' && call.url === `${HAPI.url}/Person/p4`
        ? json(person('p4', { meta: { versionId: '7' }, link: [{ target: { reference: 'Patient/old' } }] }))
        : undefined,
      (call) => call.method === 'PUT' && call.url === `${HAPI.url}/Person/p4` ? json(call.body) : undefined,
    )

    const res = await send('PUT', '/fhir-persons/hapi/p4/links', {
      links: [{ reference: 'Practitioner/dr-1', display: 'Dr One', assurance: 'level3' }],
    })
    expect(res.status).toBe(200)

    const update = calls.find((call) => call.method === 'PUT')
    expect(update?.ifMatch).toBe('W/"7"')
    expect(update?.authorization).toBe('Bearer service-write-scope')
    expect(update?.body).toMatchObject({
      id: 'p4',
      name: [{ family: 'Doe', given: ['Jane'] }],
      link: [{ target: { reference: 'Practitioner/dr-1', display: 'Dr One' }, assurance: 'level3' }],
    })
  })

  it('refuses a link to anything but a Patient, Practitioner or RelatedPerson', async () => {
    const res = await send('PUT', '/fhir-persons/hapi/p4/links', { links: [{ reference: 'Organization/o1', assurance: 'level1' }] })
    expect(res.status).toBe(400)
  })

  it('answers 404 for a server that is not registered, without calling upstream', async () => {
    const before = calls.length
    expect((await send('GET', '/fhir-persons/nope?name=x')).status).toBe(404)
    expect(calls.length).toBe(before)
  })

  it('answers 404 when the Person does not exist upstream', async () => {
    expect((await send('GET', '/fhir-persons/hapi/missing')).status).toBe(404)
  })

  it('refuses a Person id that is not a FHIR id', async () => {
    expect((await send('GET', '/fhir-persons/hapi/..%2Fmetadata')).status).toBe(400)
  })
})
