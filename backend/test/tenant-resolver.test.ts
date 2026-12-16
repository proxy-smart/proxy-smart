// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { config } from '../src/config'
import type { TenantResolver } from '@proxy-smart/extension-api'
import { forEachTenant, registerTenantResolver, tenantContextPlugin, tlsAskRoutes } from '../src/lib/tenant-resolver'
import { z } from 'zod'
import { jsonBody } from './helpers/http'

const WhoAmIBody = z.object({ realm: z.string().nullable() })

const ACME = { realm: 'acme', origin: 'https://acme.example.org' }
const GLOBEX = { realm: 'globex', origin: 'https://globex.example.org' }

const byHost: TenantResolver = {
  resolve(request) {
    const host = new URL(request.url).host
    if (host === 'api.example.org') return 'default'
    if (host === 'acme.example.org') return { tenant: ACME }
    return 'unknown'
  },
  list: async () => [ACME, GLOBEX],
}

const app = () => new Elysia().use(tenantContextPlugin).get('/whoami', async () => {
  await Promise.resolve()
  return { realm: config.keycloak.realm, baseUrl: config.baseUrl }
})

let unregister: (() => void) | null = null
afterEach(() => {
  unregister?.()
  unregister = null
})

describe('tenant resolver', () => {
  it('serves the deployment realm when no resolver is registered', async () => {
    const res = await app().handle(new Request('https://acme.example.org/whoami'))
    expect((await jsonBody(res, WhoAmIBody)).realm).toBe(config.keycloak.defaultRealm)
  })

  it('runs the request inside the tenant its host names', async () => {
    unregister = registerTenantResolver(byHost)
    const res = await app().handle(new Request('https://acme.example.org/whoami'))
    expect(await res.json()).toEqual({ realm: 'acme', baseUrl: 'https://acme.example.org' })
  })

  it('keeps the default host on the deployment realm', async () => {
    unregister = registerTenantResolver(byHost)
    const res = await app().handle(new Request('https://api.example.org/whoami'))
    expect((await jsonBody(res, WhoAmIBody)).realm).toBe(config.keycloak.defaultRealm)
  })

  it('answers 404 for a host no tenant is registered on', async () => {
    unregister = registerTenantResolver(byHost)
    const res = await app().handle(new Request('https://unknown.example.org/whoami'))
    expect(res.status).toBe(404)
  })

  it('keeps operator-only paths off tenant hosts', async () => {
    unregister = registerTenantResolver(byHost)
    const operatorApp = new Elysia().use(tenantContextPlugin)
      .post('/admin/restart', () => 'restarting')
      .get('/admin/keycloak-config', () => 'connection')
      .get('/admin/monitoring/auth/events', () => 'tenant events')
    expect((await operatorApp.handle(new Request('https://acme.example.org/admin/restart', { method: 'POST' }))).status).toBe(404)
    expect((await operatorApp.handle(new Request('https://acme.example.org/admin/keycloak-config'))).status).toBe(404)
    expect(await (await operatorApp.handle(new Request('https://acme.example.org/admin/monitoring/auth/events'))).text()).toBe('tenant events')
    expect((await operatorApp.handle(new Request('https://acme.example.org/platform/tenants'))).status).toBe(404)
    expect(await (await operatorApp.handle(new Request('https://api.example.org/admin/restart', { method: 'POST' }))).text()).toBe('restarting')
  })

  it('refuses a second resolver', () => {
    unregister = registerTenantResolver(byHost)
    expect(() => registerTenantResolver(byHost)).toThrow(/already registered/)
  })

  it('runs background jobs for the deployment realm and then each tenant', async () => {
    unregister = registerTenantResolver(byHost)
    const realms: (string | null)[] = []
    await forEachTenant(async () => {
      realms.push(config.keycloak.realm)
      if (config.keycloak.realm === 'acme') throw new Error('acme is down')
    })
    expect(realms).toEqual([config.keycloak.defaultRealm, 'acme', 'globex'])
  })
})

describe('on-demand TLS ask', () => {
  const ownHost = new URL(config.defaultBaseUrl).hostname
  const ask = (domain: string, via = 'http://proxy-smart-backend:8445') =>
    new Elysia().use(tenantContextPlugin).use(tlsAskRoutes)
      .handle(new Request(`${via}/tenancy/tls-ask?domain=${encodeURIComponent(domain)}`))

  it('allows only the deployment host when no resolver is registered', async () => {
    expect((await ask(ownHost)).status).toBe(200)
    expect((await ask('acme.example.org')).status).toBe(404)
  })

  it('allows a host the resolver maps to a tenant, asked from a host it does not know', async () => {
    unregister = registerTenantResolver(byHost)
    const res = await ask('ACME.example.org.')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  it('refuses hosts that resolve to the default realm, to no tenant, or are not host names', async () => {
    unregister = registerTenantResolver(byHost)
    for (const domain of ['api.example.org', 'unknown.example.org', '', 'acme.example.org:8443', 'acme.example.org/x', 'user@acme.example.org', 'a'.repeat(254)]) {
      expect({ domain, status: (await ask(domain)).status }).toEqual({ domain, status: 404 })
    }
  })

  it('refuses when the resolver fails', async () => {
    unregister = registerTenantResolver({ resolve: () => Promise.reject(new Error('database down')), list: async () => [] })
    expect((await ask('acme.example.org')).status).toBe(404)
    expect((await ask(ownHost)).status).toBe(200)
  })
})
