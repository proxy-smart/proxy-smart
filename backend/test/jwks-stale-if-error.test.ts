// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, setSystemTime } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'
import { useSuiteEnv } from './helpers/test-env'

mockFhirServerStore({
  currentFhirServerStore: () => ({ getIsInitialized: () => true, getServerByName: () => null }),
  publicServerName: () => 'FHIR Server',
  getServerInfoByName: async () => ({ name: 'hapi', url: 'http://upstream.test/fhir', identifier: 'hapi', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } }),
  fhirResourceUrlFor: () => 'http://localhost:8445/proxy-smart-backend/hapi/R4',
})

const KC_BASE = 'http://kc.stale.test'
const ISSUER = `${KC_BASE}/realms/stale`
useSuiteEnv({
  KEYCLOAK_BASE_URL: KC_BASE,
  KEYCLOAK_PUBLIC_URL: KC_BASE,
  KEYCLOAK_REALM: 'stale',
  BASE_URL: 'http://localhost:8445',
})

const { privateKey, publicKey } = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
const { validateToken } = await import('../src/lib/auth')
const { config } = await import('../src/config')
const { fhirRoutes } = await import('../src/routes/fhir')

let keycloakUp = true
let jwksCalls = 0
const realFetch = globalThis.fetch
globalThis.fetch = fakeFetch((url) => {
  if (!url.endsWith('/protocol/openid-connect/certs')) return new Response('unexpected', { status: 500 })
  jwksCalls += 1
  if (!keycloakUp) throw new TypeError('fetch failed: connection refused')
  return jsonResponse({ keys: [jwk] })
})

const start = Date.now()
afterAll(() => {
  globalThis.fetch = realFetch
  setSystemTime()
})

function sign(): Promise<string> {
  return new SignJWT({ scope: 'patient/*.rs' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setSubject('u1')
    .setIssuedAt()
    .setExpirationTime('2h')
    .sign(privateKey)
}

describe('JWKS stale-if-error', () => {
  it.serial('verifies against freshly fetched keys', async () => {
    setSystemTime(new Date(start))
    const payload = await validateToken(await sign(), { enforceAudience: false })
    expect(payload.sub).toBe('u1')
    expect(jwksCalls).toBe(1)
  })

  it.serial('keeps verifying with the last keys while Keycloak is down', async () => {
    keycloakUp = false
    setSystemTime(new Date(start + 11 * 60_000))
    const payload = await validateToken(await sign(), { enforceAudience: false })
    expect(payload.sub).toBe('u1')
    expect(jwksCalls).toBe(2)
  })

  it.serial('answers 503 with Retry-After once the keys are too old, never 401', async () => {
    setSystemTime(new Date(start + 61 * 60_000))
    const token = await sign()
    const res = await fhirRoutes.handle(new Request(`http://localhost/${config.name}/hapi/R4/Patient`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    expect(res.status).toBe(503)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
  })
})
