// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it } from 'bun:test'
import { mockLoggerModule } from './helpers/mock-logger'
import { BASE_TEST_ENV, formRequest, useTestEnv } from './helpers/test-env'
import { readJson } from './helpers/fake-fetch'
import { mockAuthRouteModules } from './helpers/oauth-routes'

mockLoggerModule()
mockAuthRouteModules()

const DEADLINE_MS = 300

/** A Keycloak that accepts every request and never answers. */
const silentKeycloak = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise<Response>(() => {}) })
afterAll(() => silentKeycloak.stop(true))

const { authRoutes } = await import('../src/routes/auth')
const { keycloakFetch } = await import('../src/lib/keycloak-fetch')
const { DependencyUnavailableError } = await import('../src/lib/resilience/unavailable')

describe('Keycloak request deadline', () => {
  useTestEnv({
    ...BASE_TEST_ENV,
    KEYCLOAK_BASE_URL: `http://127.0.0.1:${silentKeycloak.port}`,
    KEYCLOAK_PUBLIC_URL: `http://127.0.0.1:${silentKeycloak.port}`,
    KEYCLOAK_ADMIN_CLIENT_ID: undefined,
    KEYCLOAK_ADMIN_CLIENT_SECRET: undefined,
    KEYCLOAK_REQUEST_TIMEOUT_MS: String(DEADLINE_MS),
  })

  it('gives up on a Keycloak call at the deadline', async () => {
    const started = performance.now()
    const error = await keycloakFetch(`http://127.0.0.1:${silentKeycloak.port}/realms/x`).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(DependencyUnavailableError)
    expect(performance.now() - started).toBeLessThan(DEADLINE_MS + 500)
  })

  it('answers the token endpoint with 503 temporarily_unavailable and Retry-After within the deadline', async () => {
    const started = performance.now()
    const res = await authRoutes.handle(formRequest('/auth/token', { grant_type: 'password', client_id: 'app', username: 'u', password: 'p' }))
    const elapsed = performance.now() - started

    expect(res.status).toBe(503)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect((await readJson(res)).error).toBe('temporarily_unavailable')
    expect(elapsed).toBeLessThan(DEADLINE_MS + 1_000)
  })
})
