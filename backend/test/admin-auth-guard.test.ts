// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Admin Auth Guard — structural enforcement tests.
 *
 * The admin router's `.guard()` only sets OpenAPI `security` metadata, so a scoped
 * `onBeforeHandle` must enforce validateAdminToken before any admin handler runs:
 *   - missing/invalid token            → 401, handler NOT reached
 *   - valid token lacking admin role   → 403, handler NOT reached
 *   - valid admin token                → handler runs (no regression)
 *
 * Tokens are real RS256 JWTs verified against a local key (the JWKS resolver is mocked via the
 * shared helper), so admin tokens must carry the admin-client audience. The DICOM
 * server list is the fixture: it reads runtime config only, so a spy proves whether
 * the handler ran.
 */

import { describe, it, expect, beforeEach, spyOn } from 'bun:test'
import { useSuiteEnv } from './helpers/test-env'
import { Elysia } from 'elysia'

// ── Shared JWKS mock + key (side-effect import BEFORE auth is imported) ────────
import { signTestToken } from './helpers/jwt-test-keys'

// ── Config env so issuer + audience resolve from real config ──────────────────
const KC_BASE = 'http://localhost:8080'
const REALM = 'proxy-smart'
const ISSUER = `${KC_BASE}/realms/${REALM}`
const ADMIN_CLIENT_ID = 'admin-ui'

const ENV: Record<string, string> = {
  KEYCLOAK_BASE_URL: KC_BASE,
  KEYCLOAK_PUBLIC_URL: KC_BASE,
  KEYCLOAK_REALM: REALM,
  KEYCLOAK_ADMIN_CLIENT_ID: ADMIN_CLIENT_ID,
  BASE_URL: 'http://localhost:8445',
  FHIR_SERVER_BASE: 'http://localhost:1/fhir',
}
// ── Token fixtures (real, correctly-audienced RS256 JWTs) ─────────────────────
function adminToken(): string {
  return signTestToken({
    iss: ISSUER,
    sub: 'admin-user',
    aud: ADMIN_CLIENT_ID,
    azp: ADMIN_CLIENT_ID,
    realmRoles: ['admin'],
    clientRoles: { 'realm-management': ['manage-users'] },
    email: 'admin@example.com',
    preferred_username: 'admin',
  })
}

function nonAdminToken(): string {
  // Valid signature + correct admin-client audience, but NO admin role → 403.
  return signTestToken({
    iss: ISSUER,
    sub: 'patient-user',
    aud: ADMIN_CLIENT_ID,
    azp: ADMIN_CLIENT_ID,
    realmRoles: ['offline_access'],
    email: 'patient@example.com',
    preferred_username: 'patient',
  })
}

/**
 * What a signed-in end user actually holds: audienced to the proxy FHIR base, no admin role.
 * `validateToken`'s default audience set prefix-matches that base, so this token satisfied the
 * FHIR-server management routes back when they were mounted outside the admin router.
 */
function fhirAudiencedToken(): string {
  return signTestToken({
    iss: ISSUER,
    sub: 'patient-user',
    aud: 'http://localhost:8445/proxy-smart-backend/hapi-fhir-server/R4',
    azp: 'patient-portal',
    realmRoles: ['offline_access'],
    email: 'patient@example.com',
    preferred_username: 'patient',
  })
}

// Wrong-signature token → 401 (signed with a throwaway HS256 secret).
const INVALID_TOKEN = 'not.a.valid-jwt'

// ── Spy on the fixture handler's only dependency ──────────────────────────────
import * as dicomServerConfig from '../src/lib/dicom-server-config'
const listDicomSpy = spyOn(dicomServerConfig, 'getRuntimeDicomServers').mockImplementation(() => [])

// ── Import the REAL admin routes after the spy is installed ────────────────────
const { adminRoutes } = await import('../src/routes/admin')
const { monitoringStreamRoutes } = await import('../src/routes/monitoring')
const { getResourceRegistry } = await import('../src/lib/ai/tool-registry')

// Scoped lifecycle hooks resolve only when mounted in a root Elysia instance,
// exactly as app-factory.ts does (`rootApp.use(adminRoutes)`).
function createApp() {
  return new Elysia().use(adminRoutes)
}

function auditorToken(): string {
  // Read-only: the product's auditor role plus Keycloak's own read role, no write role anywhere.
  return signTestToken({
    iss: ISSUER,
    sub: 'idp-drift-check',
    aud: ADMIN_CLIENT_ID,
    azp: ADMIN_CLIENT_ID,
    realmRoles: ['proxy-smart-auditor'],
    clientRoles: { 'realm-management': ['view-identity-providers'] },
    preferred_username: 'service-account-idp-drift-check',
  })
}

function adminReq(method: string, path: string, token?: string) {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  return new Request(`http://localhost${path}`, { method, headers })
}

useSuiteEnv(ENV)

beforeEach(() => {
  listDicomSpy.mockClear()
})

describe('Admin auth guard — rejections', () => {
  // Asserted on the guard's own answer, not on listDicomSpy: tests here run concurrently, and the
  // admin case below reaches that handler on purpose. The handler only ever answers 200 with a list.
  it('rejects a request with NO Authorization header → 401 and never reaches the handler', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/dicom-servers'))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized', details: 'Bearer token required' })
  })

  it('rejects an invalid token → 401 and never reaches the handler', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/dicom-servers', INVALID_TOKEN))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized', details: 'Invalid or expired token' })
  })

  it('rejects a valid NON-admin token → 403 and never reaches the handler', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/dicom-servers', nonAdminToken()))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden', details: 'Admin role required for this deployment' })
  })

  it('decides who is asking before it validates what they sent', async () => {
    const send = (token?: string) => createApp().handle(new Request('http://localhost/admin/fhir-servers', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: '{}',
    }))
    expect((await send()).status).toBe(401)
    expect((await send(nonAdminToken())).status).toBe(403)
    expect((await send(adminToken())).status).toBe(422)
  })
})

describe('Admin auth guard — auditor', () => {
  it('lets an auditor read an auditor-readable route', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/idps', auditorToken()))
    expect([401, 403]).not.toContain(res.status)
  })

  it('refuses an auditor any write, even on an auditor-readable route', async () => {
    const res = await createApp().handle(adminReq('DELETE', '/admin/idps/maxhealth', auditorToken()))
    expect(res.status).toBe(403)
  })

  it('lets an auditor list FHIR servers but not read their mTLS material', async () => {
    const list = await createApp().handle(adminReq('GET', '/admin/fhir-servers', auditorToken()))
    expect([401, 403]).not.toContain(list.status)
    const mtls = await createApp().handle(adminReq('GET', '/admin/fhir-servers/hapi-fhir-server/mtls', auditorToken()))
    expect(mtls.status).toBe(403)
  })

  it('refuses an auditor a read nobody opened to auditors, and never runs the handler', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/dicom-servers', auditorToken()))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden', details: 'Admin role required for this deployment' })
  })
})

describe('Admin auth guard — positive (no regression)', () => {
  it.serial('allows a valid admin token → reaches the handler', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/dicom-servers', adminToken()))
    expect(res.status).toBe(200)
    expect(listDicomSpy).toHaveBeenCalledTimes(1)
  })
})

/**
 * FHIR server management used to sit outside the admin router, behind a bare `validateToken`.
 * Its default audience set prefix-matches the proxy FHIR base, so an ordinary SMART app token
 * passed — and nothing checked roles. Registering, repointing and deleting servers, and
 * uploading mTLS client certificates, were all reachable by any signed-in user.
 *
 * Only routes whose body schema is trivial or absent are exercised: Elysia validates the body
 * before the guard answers, so a bodyless PATCH is a 422 rather than a 401. The guard is one
 * `onBeforeHandle` over the whole router, so these three stand for all of them.
 */
describe('smart-config reconciliation is admin-only', () => {
  // These write to the realm — reconcile-resource-indicators creates clients,
  // scopes and audience mappers; reconcile-client-home-urls sets baseUrl on every
  // SMART client. Their handlers called plain validateToken, which authenticates
  // but checks no role, so the guard was the only thing enforcing admin. Pinned
  // here so a handler-level change cannot quietly become the sole gate again.
  const PATHS = [
    '/admin/smart-config/refresh',
    '/admin/smart-config/reconcile-resource-indicators',
    '/admin/smart-config/reconcile-client-home-urls',
  ]

  it.each(PATHS)('refuses POST %s with no token', async (path) => {
    const res = await createApp().handle(adminReq('POST', path))
    expect(res.status).toBe(401)
  })

  it.each(PATHS)('refuses POST %s with a valid NON-admin token', async (path) => {
    const res = await createApp().handle(adminReq('POST', path, nonAdminToken()))
    expect(res.status).toBe(403)
  })

  it.each(PATHS)('refuses POST %s with a FHIR-audienced end-user token', async (path) => {
    const res = await createApp().handle(adminReq('POST', path, fhirAudiencedToken()))
    expect([401, 403]).toContain(res.status)
  })
})

describe('FHIR server management is admin-only', () => {
  function req(method: string, path: string, token?: string, body?: unknown) {
    const headers: Record<string, string> = {}
    if (token) headers.authorization = `Bearer ${token}`
    if (body !== undefined) headers['content-type'] = 'application/json'
    return new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  const CASES: [string, string, unknown][] = [
    ['PATCH', '/admin/fhir-servers/hapi-fhir-server/settings', { listedInBrandBundle: false }],
    ['DELETE', '/admin/fhir-servers/hapi-fhir-server', undefined],
    ['GET', '/admin/fhir-servers/hapi-fhir-server/mtls', undefined],
  ]

  it.each(CASES)('refuses %s %s with no token', async (method, path, body) => {
    const res = await createApp().handle(req(method, path, undefined, body))
    expect(res.status).toBe(401)
  })

  it.each(CASES)('refuses %s %s with a FHIR-audienced end-user token', async (method, path, body) => {
    const res = await createApp().handle(req(method, path, fhirAudiencedToken(), body))
    expect([401, 403]).toContain(res.status)
  })

  it('no longer serves FHIR server management outside the admin router', async () => {
    const res = await createApp().handle(
      req('PATCH', '/fhir-servers/hapi-fhir-server/settings', undefined, { strictCapabilities: true }),
    )
    expect(res.status).toBe(404)
  })

  it('no longer serves the per-server FHIR MCP endpoint', async () => {
    const res = await createApp().handle(req('POST', '/fhir/hapi-fhir-server/mcp', fhirAudiencedToken(), {}))
    expect(res.status).toBe(404)
    expect(res.headers.has('deprecation')).toBe(false)
  })
})

/**
 * Monitoring used to authenticate on its own with a bare `validateToken`, so a SMART app token
 * read every user's auth events, OAuth flows and FHIR traffic. Its reads and streams now sit under
 * /admin behind the guard, and each handler still asks for admin-API read access itself.
 */
describe('monitoring is admin-only', () => {
  function streamApp() {
    return new Elysia().use(monitoringStreamRoutes).get('/sibling', () => 'open')
  }

  const READ = '/admin/monitoring/auth/events'
  const STREAM = '/admin/monitoring/auth/events/stream'

  it.each([READ, '/admin/monitoring/oauth/analytics'])('refuses GET %s with no token', async (path) => {
    expect((await createApp().handle(adminReq('GET', path))).status).toBe(401)
  })

  it('refuses a read with a FHIR-audienced end-user token', async () => {
    const res = await createApp().handle(adminReq('GET', READ, fhirAudiencedToken()))
    expect([401, 403]).toContain(res.status)
  })

  it('refuses a read with a valid non-admin token', async () => {
    expect((await createApp().handle(adminReq('GET', READ, nonAdminToken()))).status).toBe(403)
  })

  it('serves a read to an admin and to an auditor', async () => {
    expect((await createApp().handle(adminReq('GET', READ, adminToken()))).status).toBe(200)
    expect((await createApp().handle(adminReq('GET', READ, auditorToken()))).status).toBe(200)
  })

  it('refuses a stream without an admin-API reader, and takes no token from the query', async () => {
    expect((await streamApp().handle(adminReq('GET', STREAM))).status).toBe(401)
    expect((await streamApp().handle(adminReq('GET', `${STREAM}?token=${adminToken()}`))).status).toBe(401)
    expect((await streamApp().handle(adminReq('GET', STREAM, nonAdminToken()))).status).toBe(403)
  })

  it('opens a stream for an admin', async () => {
    const res = await streamApp().handle(adminReq('GET', STREAM, adminToken()))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    await res.body?.cancel()
  })

  it('keeps the stream guard off sibling routes', async () => {
    expect((await streamApp().handle(adminReq('GET', '/sibling'))).status).toBe(200)
  })

  it('no longer serves monitoring outside /admin', async () => {
    expect((await streamApp().handle(adminReq('GET', '/monitoring/auth/events', adminToken()))).status).toBe(404)
    expect((await createApp().handle(adminReq('GET', '/monitoring/auth/events', adminToken()))).status).toBe(404)
  })

  it('offers the reads to the MCP surface but never a stream, which no read could finish', () => {
    const paths = [...getResourceRegistry().values()].map((resource) => resource.path)
    expect(paths).toContain(READ)
    expect(paths.some((path) => path.endsWith('/stream'))).toBe(false)
  })
})

describe('FHIR capabilities are admin-only', () => {
  it('refuses a FHIR-audienced end-user token', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/capabilities/', fhirAudiencedToken()))
    expect([401, 403]).toContain(res.status)
  })

  it('refuses a refresh with no token', async () => {
    expect((await createApp().handle(adminReq('POST', '/admin/capabilities/refresh'))).status).toBe(401)
  })
})

describe('detailed system status is admin-only', () => {
  it('refuses a caller with no token', async () => {
    expect((await createApp().handle(adminReq('GET', '/admin/status'))).status).toBe(401)
  })

  it('refuses a FHIR-audienced end-user token', async () => {
    const res = await createApp().handle(adminReq('GET', '/admin/status', fhirAudiencedToken()))
    expect([401, 403]).toContain(res.status)
  })
})
