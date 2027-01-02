// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { applyEnv, overrideEnv } from './helpers/test-env'
import { fakeFetch, jsonResponse, readJson } from './helpers/fake-fetch'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { signTestToken } from './helpers/jwt-test-keys'

const KC = 'http://localhost:8080'
const savedEnv = overrideEnv({
  KEYCLOAK_BASE_URL: KC, KEYCLOAK_PUBLIC_URL: KC, KEYCLOAK_REALM: 'proxy-smart', KEYCLOAK_ADMIN_CLIENT_ID: 'admin-ui', KEYCLOAK_ADMIN_CLIENT_SECRET: 'secret',
  BASE_URL: 'http://localhost:8445', SHL_EXCHANGE_CLIENT_ID: 'shl', SHL_EXCHANGE_CLIENT_SECRET: 'secret', RESEND_API_KEY: 'test-key',
})
const UPSTREAM = 'http://notify.test/fhir'
const SERVER = { name: 'HAPI FHIR Server', identifier: 'hapi', url: UPSTREAM, lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } }
const { admin } = fakeKcAdmin()
mockKcAdminFactory(async () => admin)
mockFhirServerStore({ ensureServersInitialized: async () => {}, getAllServers: async () => [SERVER], getDefaultFhirServer: async () => SERVER, getServerInfoByName: async (id: string) => (id === SERVER.identifier ? SERVER : null) })
const { consentNotifyRoutes } = await import('../src/routes/api/consent-notify')

const realFetch = globalThis.fetch
let accounts: { fhirUser: string; email: string; emailVerified: boolean }[]
let mailed: string[]

beforeEach(() => {
  mailed = []
  admin.users.find = async (query) => accounts.filter(({ fhirUser }) => query?.q === `fhirUser:${fhirUser}`)
  globalThis.fetch = fakeFetch((url, init) => {
    if (url.startsWith(UPSTREAM)) return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry: url.includes(encodeURIComponent('Patient/anna')) ? [{ resource: { resourceType: 'Person', id: 'p1' } }] : [] })
    if (url.includes('resend.com')) { mailed.push(String(init?.body)); return jsonResponse({ id: 'mail' }) }
    return jsonResponse({ access_token: 'service', expires_in: 300 })
  })
})
afterAll(() => { globalThis.fetch = realFetch; applyEnv(savedEnv) })

const request = async () => {
  const token = signTestToken({ iss: `${KC}/realms/proxy-smart`, aud: 'admin-ui', azp: 'admin-ui', extra: { fhirUser: 'Practitioner/7' } })
  return readJson(await new Elysia().use(consentNotifyRoutes).handle(new Request('http://localhost/consent/notify-access-request', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ patientReference: 'Patient/anna', practitionerName: 'Dr. Smith' }),
  })))
}

describe('the patient an access request is emailed to', () => {
  it.serial.each(['Patient/anna', 'Person/p1'])('is found when their account is %s', async (fhirUser) => {
    accounts = [{ fhirUser, email: 'anna@example.com', emailVerified: true }]
    expect(await request()).toEqual({ sent: true })
    expect(mailed).toHaveLength(1)
    expect(mailed[0]).toContain('anna@example.com')
  })

  it.serial('is nobody when no verified account is theirs', async () => {
    accounts = [{ fhirUser: 'Person/p1', email: 'anna@example.com', emailVerified: false }, { fhirUser: 'Person/p2', email: 'eve@example.com', emailVerified: true }]
    expect(await request()).toMatchObject({ sent: false })
    expect(mailed).toEqual([])
  })
})
