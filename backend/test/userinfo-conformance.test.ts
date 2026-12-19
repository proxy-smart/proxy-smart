// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach } from 'bun:test'
import { mockLoggerModule } from './helpers/mock-logger'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { basicAuth, omitTestEnv, useTestEnv } from './helpers/test-env'
import { jsonResponse, readJson, stubKeycloakEndpoint } from './helpers/fake-fetch'
import { jwtClaims, mockAuthRouteModules, signRealmToken } from './helpers/oauth-routes'

mockLoggerModule()
mockKcAdminFactory(async () => fakeKcAdmin().admin)
mockAuthRouteModules({ validateToken: async (token) => jwtClaims(token) })

const keycloak = stubKeycloakEndpoint('token', () => jsonResponse({ active: true }))

import { authRoutes } from '../src/routes/auth'

const userinfo = (token: string) =>
  authRoutes.handle(new Request('http://localhost/auth/userinfo', { headers: { authorization: `Bearer ${token}` } }))

const ada = () => signRealmToken({
  sub: 'u1',
  given_name: 'Ada',
  family_name: 'Lovelace',
  preferred_username: 'ada',
  email: 'ada@example.org',
  fhirUser: 'Practitioner/123',
})

describe('GET /auth/userinfo', () => {
  useTestEnv({ ...omitTestEnv('FHIR_BASE_URL', 'PROXY_NAME'), FHIR_SERVER_BASE: 'http://localhost:8081/fhir' })

  beforeEach(() => {
    keycloak.reset()
  })

  it('answers with the sub and standard claims an OpenID Connect client requires', async () => {
    const res = await userinfo(ada())

    expect(res.status).toBe(200)
    expect(await readJson(res)).toMatchObject({
      sub: 'u1',
      given_name: 'Ada',
      family_name: 'Lovelace',
      preferred_username: 'ada',
      email: 'ada@example.org',
      fhirUser: 'Practitioner/123',
    })
  })

  it('keeps the profile fields the admin UI reads', async () => {
    const res = await userinfo(ada())

    expect(await readJson(res)).toMatchObject({
      id: 'u1',
      name: [{ text: 'Ada Lovelace' }],
      username: 'ada',
      firstName: 'Ada',
      lastName: 'Lovelace',
    })
  })

  it("asks Keycloak, as the proxy's own client, whether the token's session still stands", async () => {
    const token = ada()
    await userinfo(token)

    expect(keycloak.last().authorization).toBe(basicAuth('admin-service', 'admin-secret'))
    expect(keycloak.last().params.get('token')).toBe(token)
  })

  it('refuses a token whose session has ended, such as after signing out in another app', async () => {
    keycloak.reset(() => jsonResponse({ active: false }))

    const res = await userinfo(ada())

    expect(res.status).toBe(401)
    expect((await readJson(res)).error).toBe('invalid_token')
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })

  it('answers 503 when Keycloak cannot say, which says nothing about the session', async () => {
    keycloak.reset(() => jsonResponse({ error: 'unknown_error' }, 500))

    const res = await userinfo(ada())

    expect(res.status).toBe(503)
  })
})
