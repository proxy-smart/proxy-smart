// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { Elysia } from 'elysia'
import { fakeKcAdmin, type FakeKcAdmin } from './helpers/keycloak-admin'
import { jsonBody } from './helpers/http'
import { ErrorBody } from './helpers/error-body'

mock.module('../src/lib/auth', () => ({
  validateToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
  validateAdminToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
}))

const REALM_SCOPES = ['openid', 'profile', 'launch', 'offline_access', 'resource-indicators']
const EXISTING = { id: 'existing-id', clientId: 'existing-app', protocol: 'openid-connect', publicClient: true }

let kc: FakeKcAdmin
let roles: string[]
let mappers: string[]

function freshRealm(): void {
  kc = fakeKcAdmin({ realmScopes: REALM_SCOPES.map((name) => ({ id: `scope-${name}`, name })), clients: [EXISTING] })
  roles = []
  mappers = []
  kc.admin.clients.listRoles = async () => roles.map((name) => ({ name }))
  kc.admin.clients.createRole = async (role) => { roles.push(role?.name ?? ''); return { roleName: role?.name ?? '' } }
  kc.admin.clients.delRole = async () => {}
  kc.admin.clients.listProtocolMappers = async () => []
  kc.admin.clients.delProtocolMapper = async () => {}
  kc.admin.clients.addProtocolMapper = async (_query, mapper) => { mappers.push(mapper?.name ?? '') }
}
freshRealm()

const refused = () => Promise.reject(Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } }))

mock.module('../src/lib/keycloak-plugin', () => ({
  keycloakPlugin: new Elysia({ name: 'kc-stub' }).decorate('getAdmin', async () => kc.admin),
}))

const { smartAppsRoutes } = await import('../src/routes/admin/smart-apps')
const app = new Elysia().use(smartAppsRoutes)

const send = (method: 'POST' | 'PUT', path: string, body: unknown) =>
  app.handle(new Request(`http://localhost/smart-apps${path}`, {
    method,
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }))
const create = (body: Record<string, unknown>) =>
  send('POST', '/', { clientId: 'new-app', name: 'New app', redirectUris: ['https://app.example.com/cb'], ...body })

describe('creating a SMART app', () => {
  beforeEach(freshRealm)

  it('attaches the requested scopes, offline access included, and answers with the client', async () => {
    const res = await create({ defaultClientScopes: ['openid', 'launch'], optionalClientScopes: ['profile'], allowOfflineAccess: true })
    expect(res.status).toBe(200)
    expect<unknown>(kc.defaultScopeNames()).toEqual(expect.arrayContaining(['openid', 'launch', 'resource-indicators']))
    expect(kc.optionalScopeNames()).toEqual(['profile', 'offline_access'])
  })

  it('does not report success when Keycloak refuses a scope', async () => {
    kc.admin.clients.addOptionalClientScope = refused
    const res = await create({ defaultClientScopes: ['openid'], optionalClientScopes: ['launch'] })
    expect(res.status).toBe(500)
    expect((await jsonBody(res, ErrorBody)).error).toContain('scope launch')
  })

  it('does not report success when an audience mapper or a role is not created', async () => {
    kc.admin.clients.addProtocolMapper = refused
    kc.admin.clients.createRole = refused
    const res = await create({ audienceClients: ['fhir-api'], requiredRoles: ['clinician'] })
    expect(res.status).toBe(500)
    const { error } = await jsonBody(res, ErrorBody)
    expect(error).toContain('audience fhir-api')
    expect(error).toContain('role clinician')
  })
})

describe('updating a SMART app', () => {
  beforeEach(freshRealm)

  it('does not report success when the audience mappers cannot be replaced', async () => {
    kc.admin.clients.listProtocolMappers = refused
    const res = await send('PUT', '/existing-app', { audienceClients: ['fhir-api'] })
    expect(res.status).toBe(500)
    expect((await jsonBody(res, ErrorBody)).error).toContain('audience mappers')
  })

  it('creates the roles it was asked for and answers success', async () => {
    const res = await send('PUT', '/existing-app', { requiredRoles: ['clinician'], audienceClients: ['fhir-api'] })
    expect(res.status).toBe(200)
    expect(roles).toEqual(['clinician'])
    expect(mappers).toEqual(['audience-fhir-api'])
  })
})
