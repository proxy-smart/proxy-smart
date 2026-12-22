// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mockLoggerModule } from './helpers/mock-logger'

mockLoggerModule()

import { authRoutes } from '../src/routes/auth'
import { tlsAskRoutes } from '../src/lib/tenant-resolver'

const ROOT = join(import.meta.dir, '..', '..')
const COMPOSE = readFileSync(join(ROOT, 'docker-compose.beta.yml'), 'utf8')
const TENANTS = readFileSync(join(ROOT, 'docker-compose.beta.tenants.yml'), 'utf8')
const CADDY = readFileSync(join(ROOT, 'docker-compose.caddy.yml'), 'utf8')
const REMOTE = readFileSync(join(ROOT, '.github', 'scripts', 'deploy-beta-remote.sh'), 'utf8')

/** Compose interpolation as beta runs it without overrides: `${NAME:-default}` becomes the default. */
function expandDefaults(value: string): string {
  return value.replace(/\$\{[A-Z_]+:-([^}]*)\}/g, '$1')
}

function labelValues(file: string, key: string): string[] {
  return file.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(`${key}:`))
    .map((l) => expandDefaults(l.slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, '$2')))
}

function caddyPaths(matcher: string, file = COMPOSE, prefix = 'caddy'): string[] {
  return (labelValues(file, `${prefix}.${matcher}.path`)[0] ?? '').split(/\s+/).filter(Boolean)
}

/** Caddy: a lone trailing * is a prefix match; with any other *, every * matches within one segment. Case never matters. */
function caddyMatches(patterns: string[], requested: string): boolean {
  const path = requested.toLowerCase()
  return patterns.map((p) => p.toLowerCase()).some((pattern) => {
    if (!pattern.includes('*')) return pattern === path
    if (pattern.endsWith('*') && !pattern.slice(0, -1).includes('*')) return path.startsWith(pattern.slice(0, -1))
    const regex = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)
    return regex.test(path)
  })
}

describe('beta reverse proxy allowlist', () => {
  it('leaves every /auth route to the backend rather than Keycloak', () => {
    const keycloak = caddyPaths('@keycloak')
    const routes = [...new Set(authRoutes.routes.map((r) => r.path.replace(/:[^/]+/g, 'x').replace(/\*$/, 'x')))]
    expect(routes.filter((path) => caddyMatches(keycloak, path))).toEqual([])
  })

  it('keeps the Keycloak account console off the public host, where the consent app manages app access', () => {
    const keycloak = caddyPaths('@keycloak')
    for (const path of ['/auth/realms/proxy-smart/account', '/auth/realms/proxy-smart/account/applications']) {
      expect(caddyMatches(keycloak, path)).toBe(false)
    }
  })

  it('exposes the back-channel logout endpoint a brokered identity provider posts logout tokens to', () => {
    const keycloak = caddyPaths('@keycloak')
    expect(caddyMatches(keycloak, '/auth/realms/proxy-smart/protocol/openid-connect/logout/backchannel-logout')).toBe(true)
    expect(caddyMatches(keycloak, '/auth/realms/proxy-smart/protocol/openid-connect/token')).toBe(false)
  })
})

describe('beta security headers', () => {
  it('imports a header snippet the shared proxy declares, on the main and the tenant hosts', () => {
    const declared = labelValues(CADDY, 'caddy').map((v) => v.replace(/^\((.*)\)$/, '$1'))
    const imported = [...labelValues(COMPOSE, 'caddy.import'), ...labelValues(TENANTS, 'caddy_1.import')]
    expect(imported.length).toBe(2)
    expect(imported.filter((name) => !declared.includes(name))).toEqual([])
  })
})

describe('beta tenant hosts', () => {
  const realm = 'proxy-smart'
  const tenantKeycloak = caddyPaths('@tenant_keycloak', TENANTS, 'caddy_1')
  const defaultRealm = caddyPaths('@default_realm', TENANTS, 'caddy_1')
  const foreignRealm = caddyPaths('@foreign_realm', TENANTS)

  it('serves every Keycloak browser path of the main host for any realm', () => {
    const wildcarded = caddyPaths('@keycloak').map((p) => p.replace(`/auth/realms/${realm}/`, '/auth/realms/*/'))
    expect(wildcarded.filter((p) => !tenantKeycloak.includes(p))).toEqual([])
    expect(caddyMatches(tenantKeycloak, '/auth/realms/acme/account/resources/r1/permissions')).toBe(false)
  })

  it('leaves every backend /auth route to the backend on tenant hosts', () => {
    const routes = [...new Set(authRoutes.routes.map((r) => r.path.replace(/:[^/]+/g, 'x').replace(/\*$/, 'x')))]
    expect(routes.filter((path) => caddyMatches(tenantKeycloak, path))).toEqual([])
    expect(caddyMatches(tenantKeycloak, '/auth/realms/acme/protocol/openid-connect/token')).toBe(false)
  })

  it('blocks the deployment realm on tenant hosts in any letter case', () => {
    for (const path of [`/auth/realms/${realm}`, `/auth/realms/${realm}/protocol/openid-connect/auth`, '/auth/realms/Proxy-Smart/account', '/auth/realms/PROXY-SMART/.well-known/openid-configuration']) {
      expect({ path, blocked: caddyMatches(defaultRealm, path) }).toEqual({ path, blocked: true })
    }
    expect(caddyMatches(defaultRealm, '/auth/realms/acme/protocol/openid-connect/auth')).toBe(false)
    expect(caddyMatches(defaultRealm, `/auth/realms/${realm}-other/account`)).toBe(false)
    expect(labelValues(TENANTS, 'caddy_1.respond')).toEqual(['@default_realm 404'])
  })

  it("answers 404 on the main host for another realm's browser paths", () => {
    expect(caddyMatches(foreignRealm, '/auth/realms/acme/protocol/openid-connect/auth')).toBe(true)
    expect(caddyMatches(foreignRealm, '/auth/realms/acme/login-actions/authenticate')).toBe(true)
    expect(caddyMatches(foreignRealm, '/auth/realms/acme/.well-known/openid-configuration')).toBe(false)
    expect(labelValues(TENANTS, 'caddy.@foreign_realm.not')).toEqual([`path /auth/realms/${realm} /auth/realms/${realm}/*`])
    expect(labelValues(TENANTS, 'caddy.respond')).toEqual(['@foreign_realm 404'])
  })

  it('obtains tenant certificates on demand after asking the backend', async () => {
    expect(labelValues(TENANTS, 'caddy_1.tls.on_demand')).toEqual([''])
    const [fallback] = labelValues(CADDY, 'caddy_1.on_demand_tls.ask')
    const exported = REMOTE.match(/^export CADDY_ON_DEMAND_ASK=(\S+)$/m)?.[1] ?? ''
    const container = COMPOSE.match(/container_name: (proxy-smart-backend-beta)/)?.[1]
    expect(new URL(exported).host).toBe(`${container}:8445`)
    for (const url of [fallback ?? '', exported]) {
      const { pathname } = new URL(url)
      expect(tlsAskRoutes.routes.map((r) => r.path)).toContain(pathname)
    }
  })

  it('names the tenant domain for the backend and both tenant sites', () => {
    expect(labelValues(TENANTS, 'caddy_1')).toEqual(['*.${TENANT_DOMAIN:?Set TENANT_DOMAIN}', '*.${TENANT_DOMAIN:?Set TENANT_DOMAIN}'])
    expect(labelValues(TENANTS, 'TENANT_DOMAIN')).toEqual(['${TENANT_DOMAIN:?Set TENANT_DOMAIN}'])
  })
})
