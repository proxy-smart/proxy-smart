// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * MAD MAX goals:
 *  - Measurable: only the account with the invited, verified address accepts; accepting links exactly one RelatedPerson;
 *    everyone else, and every other app, changes nothing.
 *  - Achievable: the routes over an in-memory FHIR server and Keycloak account.
 *  - Desirable: HIGH, accepting decides whom an account signs in as.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { applyEnv, overrideEnv } from './helpers/test-env'
import { fakeFetch, jsonResponse, readJson } from './helpers/fake-fetch'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { signTestToken } from './helpers/jwt-test-keys'
import { isRecord, parseJson, requireRecord } from '../src/lib/type-guards'

const KC = 'http://localhost:8080'
const savedEnv = overrideEnv({
  KEYCLOAK_BASE_URL: KC, KEYCLOAK_PUBLIC_URL: KC, KEYCLOAK_REALM: 'proxy-smart', KEYCLOAK_ADMIN_CLIENT_ID: 'admin-ui', BASE_URL: 'http://localhost:8445',
  SHL_EXCHANGE_CLIENT_ID: 'shl', SHL_EXCHANGE_CLIENT_SECRET: 'secret', IAL_ENABLED: 'false',
})
const UPSTREAM = 'http://invitations.test/fhir'
const SERVER = { name: 'HAPI FHIR Server', identifier: 'hapi', url: UPSTREAM, lastUpdated: 0, metadata: { fhirVersion: 'R4', supported: true } }
const OTHER_SERVER = { ...SERVER, name: 'Archive', identifier: 'archive', url: 'http://archive.test/fhir' }

const { admin } = fakeKcAdmin()
mockKcAdminFactory(async () => admin)
mockFhirServerStore({
  ensureServersInitialized: async () => {}, getAllServers: async () => [SERVER, OTHER_SERVER],
  getDefaultFhirServer: async () => SERVER, getDefaultFhirServerUrl: async () => UPSTREAM, getServerInfoByName: async (id: string) => (id === SERVER.identifier ? SERVER : null),
})
const { config } = await import('../src/config')
const { __setConsentOverridesForTesting } = await import('../src/lib/runtime-config')
const { recordInvitationRoutes } = await import('../src/routes/api/record-invitations')
const { clearPersonCache } = await import('../src/lib/consent/person-cache')

type Res = Record<string, unknown> & { resourceType: string; id: string }
const realFetch = globalThis.fetch
let store: Map<string, Res>
let accounts: Map<string, { id: string; username: string; email?: string; emailVerified?: boolean; attributes: Record<string, string[]> }>

const key = (resource: Res) => `${resource.resourceType}/${resource.id}`
const references = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap(references)
  : isRecord(value) ? Object.entries(value).flatMap(([name, inner]) => (name === 'reference' && typeof inner === 'string' ? [inner] : references(inner))) : [])

const person = (id: string, ...links: string[]): Res => ({ resourceType: 'Person', id, link: links.map((reference) => ({ target: { reference } })) })
const relative = (change: object = {}): Res => ({
  resourceType: 'RelatedPerson', id: 'r1', active: true, patient: { reference: 'Patient/anna' }, telecom: [{ system: 'email', value: 'ben@example.com' }], ...change,
})
const consent = (change: object = {}, period: object = { start: '2020-01-01' }): Res => ({
  resourceType: 'Consent', id: 'c1', status: 'active', patient: { reference: 'Patient/anna' },
  provision: {
    type: 'deny', period,
    actor: [{ role: {}, reference: { reference: 'RelatedPerson/r1', identifier: { system: 'urn:ietf:rfc:3986', value: 'mailto:ben@example.com' } } }],
    provision: [{ type: 'permit' }],
  },
  ...change,
})

function answer(url: string, init?: RequestInit): Response {
  if (!url.startsWith(UPSTREAM)) return jsonResponse({ access_token: 'service', expires_in: 300 })
  const { pathname, searchParams } = new URL(url)
  const [type = '', id] = pathname.slice('/fhir/'.length).split('/')
  if (init?.method === 'PUT' || init?.method === 'POST') {
    const body = requireRecord(parseJson(String(init.body)), 'body')
    const saved = { ...body, resourceType: type, id: id ?? 'created' }
    store.set(key(saved), saved)
    return jsonResponse(saved)
  }
  if (id) { const found = store.get(`${type}/${id}`); return found ? jsonResponse(found) : jsonResponse({}, 404) }
  const target = searchParams.get('patient') ?? searchParams.get('relatedperson')
  const email = searchParams.get('email')
  const entry = [...store.values()].filter((resource) => resource.resourceType === type
    && (!searchParams.has('_id') || resource.id === searchParams.get('_id'))
    && (!target || references(resource).includes(target))
    && (!email || JSON.stringify(resource.telecom ?? []).includes(email))).map((resource) => ({ resource }))
  return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry })
}

const token = (sub: string, fhirUser?: string, azp = 'consent-app', server = SERVER.identifier) => signTestToken({
  iss: `${KC}/realms/proxy-smart`, aud: `${config.baseUrl}/${config.name}/${server}/R4`, azp, sub, extra: fhirUser ? { fhirUser } : {},
})
const call = (bearer: string, path = '', method = 'POST') => new Elysia().use(recordInvitationRoutes)
  .handle(new Request(`http://localhost/record-invitations${path}`, { method, headers: { authorization: `Bearer ${bearer}` } }))

const linksOf = (id: string) => references(store.get(`Person/${id}`)?.link)
const account = (id: string, fhirUser?: string, email = `${id}@example.com`, emailVerified = true) =>
  accounts.set(id, { id, username: id, email, emailVerified, attributes: fhirUser ? { fhirUser: [fhirUser] } : {} })

beforeEach(() => {
  __setConsentOverridesForTesting({ appClientId: 'consent-app' })
  clearPersonCache()
  process.env.IAL_ENABLED = 'false'
  store = new Map([person('ben', 'Patient/ben'), person('eve', 'Patient/eve'), person('anna', 'Patient/anna'), relative(), consent(),
    { resourceType: 'Patient', id: 'anna', name: [{ text: 'Anna Example' }] }].map((resource) => [key(resource), resource]))
  accounts = new Map()
  for (const id of ['ben', 'eve', 'anna']) account(id, `Person/${id}`)
  admin.users.findOne = async (query) => accounts.get(query?.id ?? '')
  admin.users.update = async ({ id }, change) => { const found = accounts.get(id ?? ''); if (found) found.attributes = change.attributes ?? {} }
  globalThis.fetch = fakeFetch(answer)
})
afterAll(() => { globalThis.fetch = realFetch; __setConsentOverridesForTesting(null); applyEnv(savedEnv) })

describe('an invitation to a health record', () => {
  it.serial('shows the invited person whose record it is, and nobody else', async () => {
    expect(await readJson(await call(token('ben', 'Person/ben'), '', 'GET'))).toEqual({ invitations: [{ relatedPersonId: 'r1', patientName: 'Anna Example', status: 'invited' }] })
    expect(await readJson(await call(token('eve', 'Person/eve'), '', 'GET'))).toEqual({ invitations: [] })
  })

  it.serial('links the account that accepts, once, and keeps its own record', async () => {
    for (let time = 0; time < 2; time++) expect((await call(token('ben', 'Person/ben'), '/r1/accept')).status).toBe(200)
    expect(linksOf('ben')).toEqual(['Patient/ben', 'RelatedPerson/r1'])
    expect(await readJson(await call(token('anna', 'Patient/anna'), '/sent', 'GET'))).toEqual({ invitations: [{ relatedPersonId: 'r1', email: 'ben@example.com', status: 'accepted' }] })
  })

  it.serial('gives an account without a FHIR identity a Person of its own', async () => {
    account('ben')
    expect((await call(token('ben'), '/r1/accept')).status).toBe(200)
    expect(accounts.get('ben')?.attributes.fhirUser).toEqual(['Person/created'])
    expect(linksOf('created')).toEqual(['RelatedPerson/r1'])
  })

  it.serial('keeps a patient\'s own record next to the one they accept', async () => {
    account('ben', 'Patient/ben')
    expect((await call(token('ben', 'Patient/ben'), '/r1/accept')).status).toBe(200)
    expect(accounts.get('ben')?.attributes.fhirUser).toEqual(['Person/created'])
    expect(linksOf('created')).toEqual(['Patient/ben', 'RelatedPerson/r1'])
  })

  const refusals: [string, () => void, string, number][] = [
    ['another address', () => {}, token('eve', 'Person/eve'), 404],
    ['an address nobody verified', () => account('ben', 'Person/ben', 'ben@example.com', false), token('ben', 'Person/ben'), 404],
    ['another app', () => {}, token('ben', 'Person/ben', 'some-app'), 403],
    ['a sign-in at another server of this deployment', () => {}, token('ben', 'Person/ben', 'consent-app', OTHER_SERVER.identifier), 403],
    ['someone after it was accepted', () => store.set('Person/first', person('first', 'RelatedPerson/r1')), token('ben', 'Person/ben'), 404],
    ['a withdrawn Consent', () => store.set('Consent/c1', consent({ status: 'inactive' })), token('ben', 'Person/ben'), 404],
    ['a Consent that is over', () => store.set('Consent/c1', consent({}, { start: '2020-01-01', end: '2020-02-01' })), token('ben', 'Person/ben'), 404],
    ['a Consent in another patient\'s record', () => store.set('Consent/c1', consent({ patient: { reference: 'Patient/eve' } })), token('ben', 'Person/ben'), 404],
    ['a RelatedPerson whose contact address alone matches', () => store.set('Consent/c1', consent({ provision: { type: 'deny', actor: [{ role: {}, reference: { reference: 'RelatedPerson/r1' } }] } })), token('ben', 'Person/ben'), 404],
    ['a relation that ended', () => store.set('RelatedPerson/r1', relative({ active: false })), token('ben', 'Person/ben'), 404],
    ['the patient themself', () => account('anna', 'Person/anna', 'ben@example.com'), token('anna', 'Person/anna'), 409],
    ['the patient themself, without a Person', () => account('anna', 'Patient/anna', 'ben@example.com'), token('anna', 'Patient/anna'), 409],
    ['a patient while assurance levels are checked', () => { account('ben', 'Patient/ben'); process.env.IAL_ENABLED = 'true' }, token('ben', 'Patient/ben'), 409],
    ['an account tied to a clinician', () => account('ben', 'Practitioner/ben'), token('ben', 'Practitioner/ben'), 409],
  ]
  for (const [who, arrange, bearer, status] of refusals) {
    it.serial(`is not accepted for ${who}`, async () => {
      arrange()
      const before = [...store.values()].filter(({ resourceType }) => resourceType === 'Person')
      expect((await call(bearer, '/r1/accept')).status).toBe(status)
      expect([...store.values()].filter(({ resourceType }) => resourceType === 'Person')).toEqual(before)
    })
  }

  it.serial('ends when the invited person declines or later leaves, and for nobody else', async () => {
    expect((await call(token('eve', 'Person/eve'), '/r1/end')).status).toBe(404)
    expect(store.get('RelatedPerson/r1')?.active).toBe(true)
    await call(token('ben', 'Person/ben'), '/r1/accept')
    expect((await call(token('ben', 'Person/ben'), '/r1/end')).status).toBe(200)
    expect(store.get('RelatedPerson/r1')).toMatchObject({ active: false, patient: { reference: 'Patient/anna' } })
  })

  it.serial('is announced only by the patient who sent it, and only from the consent app', async () => {
    expect((await call(token('eve', 'Patient/eve'), '/r1/notify')).status).toBe(404)
    expect((await call(token('dr', 'Practitioner/dr'), '/r1/notify')).status).toBe(403)
    expect((await call(token('anna', 'Patient/anna', 'some-app'), '/r1/notify')).status).toBe(403)
    expect(await readJson(await call(token('anna', 'Patient/anna'), '/r1/notify'))).toMatchObject({ sent: false })
  })

  it.serial('links to the consent app, naming the server the record is on', async () => {
    const { link } = requireRecord(await readJson(await call(token('anna', 'Patient/anna'), '/r1/notify')), 'notice')
    expect(Object.fromEntries(new URL(String(link)).searchParams)).toEqual({ invitation: 'r1', server: 'hapi' })
  })
})
