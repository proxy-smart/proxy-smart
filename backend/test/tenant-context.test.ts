// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { config } from '../src/config'
import { currentTenant, runInTenant, tenantKey } from '../src/lib/tenant-context'

const ACME = { realm: 'acme', origin: 'https://acme.example.org' }

const saved = { realm: process.env.KEYCLOAK_REALM, base: process.env.KEYCLOAK_BASE_URL, pub: process.env.KEYCLOAK_PUBLIC_URL }

beforeAll(() => {
  process.env.KEYCLOAK_REALM = 'proxy-smart'
  process.env.KEYCLOAK_BASE_URL = 'http://keycloak:8080/auth'
  process.env.KEYCLOAK_PUBLIC_URL = 'https://api.example.org/auth'
})

afterAll(() => {
  for (const [name, value] of [['KEYCLOAK_REALM', saved.realm], ['KEYCLOAK_BASE_URL', saved.base], ['KEYCLOAK_PUBLIC_URL', saved.pub]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('tenant context', () => {
  it('falls back to the deployment realm outside a tenant', () => {
    expect(currentTenant()).toBeUndefined()
    expect(config.keycloak.realm).toBe('proxy-smart')
    expect(config.keycloak.expectedIssuer).toBe('https://api.example.org/auth/realms/proxy-smart')
  })

  it('derives realm, issuer, JWKS URI and public URLs from the tenant inside a tenant', () => {
    runInTenant(ACME, () => {
      expect(config.keycloak.realm).toBe('acme')
      expect(config.keycloak.defaultRealm).toBe('proxy-smart')
      expect(config.keycloak.expectedIssuer).toBe('https://acme.example.org/auth/realms/acme')
      expect(config.keycloak.jwksUri).toBe('http://keycloak:8080/auth/realms/acme/protocol/openid-connect/certs')
      expect(config.baseUrl).toBe('https://acme.example.org')
      expect(config.keycloak.publicUrl).toBe('https://acme.example.org/auth')
    })
    expect(config.keycloak.realm).toBe('proxy-smart')
  })

  it('never lends the deployment admin credentials to a tenant', () => {
    const previous = [process.env.KEYCLOAK_ADMIN_CLIENT_ID, process.env.KEYCLOAK_ADMIN_CLIENT_SECRET]
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'admin-service'
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'deployment-secret'
    try {
      runInTenant(ACME, () => {
        expect(config.keycloak.adminClientId).toBeNull()
        expect(config.keycloak.adminClientSecret).toBeNull()
      })
      runInTenant({ ...ACME, adminClient: { id: 'admin-service', secret: 'acme-secret' } }, () => {
        expect(config.keycloak.adminClientSecret).toBe('acme-secret')
      })
      expect(config.keycloak.adminClientSecret).toBe('deployment-secret')
    } finally {
      for (const [name, value] of [['KEYCLOAK_ADMIN_CLIENT_ID', previous[0]], ['KEYCLOAK_ADMIN_CLIENT_SECRET', previous[1]]] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it('keeps concurrent requests in their own tenant across awaits', async () => {
    const seen = async (realm: string, delayMs: number) =>
      runInTenant({ realm, origin: `https://${realm}.example.org` }, async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        return config.keycloak.realm
      })
    expect(await Promise.all([seen('acme', 20), seen('globex', 5)])).toEqual(['acme', 'globex'])
  })

  it('keys caches by the effective realm', () => {
    const outside = tenantKey('client-1')
    const inside = runInTenant(ACME, () => tenantKey('client-1'))
    expect(outside).not.toBe(inside)
    expect(runInTenant(ACME, () => tenantKey('client-1'))).toBe(inside)
  })
})
