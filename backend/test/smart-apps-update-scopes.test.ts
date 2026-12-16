// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { Elysia } from 'elysia'
import { jsonBody } from './helpers/http'
import { ErrorBody } from './helpers/error-body'

const client = { id: 'internal-id', clientId: 'demo-app', protocol: 'openid-connect', enabled: true, publicClient: true }

mock.module('../src/lib/auth', () => ({
  validateToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
  validateAdminToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
}))

let updates = 0
let scopeFailure: Error | null = null

const fakeAdmin = {
  clients: {
    find: async () => [client],
    findOne: async () => client,
    update: async () => { updates += 1 },
    listDefaultClientScopes: async () => [],
    listOptionalClientScopes: async () => [],
    addDefaultClientScope: async () => { if (scopeFailure) throw scopeFailure },
    addOptionalClientScope: async () => { if (scopeFailure) throw scopeFailure },
    delDefaultClientScope: async () => undefined,
    delOptionalClientScope: async () => undefined,
  },
  clientScopes: {
    find: async () => [{ id: 's1', name: 'launch' }, { id: 's2', name: 'openid' }],
    create: async () => ({ id: 'new' }),
    listProtocolMappers: async () => [],
    addProtocolMapper: async () => undefined,
  },
  identityProviders: { findOne: async () => null },
}

mock.module('../src/lib/keycloak-plugin', () => ({
  keycloakPlugin: new Elysia({ name: 'kc-stub' }).decorate('getAdmin', async () => fakeAdmin),
}))

const { smartAppsRoutes } = await import('../src/routes/admin/smart-apps')

const app = new Elysia().use(smartAppsRoutes)
const put = (body: unknown) =>
  app.handle(new Request('http://localhost/smart-apps/demo-app', {
    method: 'PUT',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }))

describe('updating a SMART app\'s scopes', () => {
  beforeEach(() => {
    updates = 0
    scopeFailure = null
  })

  it('refuses a scope listed as both default and optional before changing anything, as create does', async () => {
    const res = await put({ defaultClientScopes: ['launch', 'openid'], optionalClientScopes: ['launch'] })
    expect(res.status).toBe(400)
    expect((await jsonBody(res, ErrorBody)).error).toContain('launch')
    expect(updates).toBe(0)
  })

  it('does not report success when Keycloak refuses the scope change', async () => {
    scopeFailure = Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } })
    const res = await put({ defaultClientScopes: ['openid'] })
    expect(res.status).not.toBe(200)
  })
})
