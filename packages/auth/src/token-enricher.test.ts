// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, test, expect } from 'bun:test'
import { enrichTokenResponse, verifyCodeRedemption } from './token-enricher'
import { MemoryStore } from './stores/memory'
import { hashAuthCode } from './auth-code'
import { makeLaunchSession, testProxyConfig } from './test-fixtures'
import type { LaunchSession } from './types'

const config = testProxyConfig()
const CLIENT_ID = 'viewer'
const REDIRECT = 'https://viewer.example.com/callback'
const SCOPE = 'openid fhirUser launch patient/ImagingStudy.rs'

function session(code: string, overrides: Partial<LaunchSession> = {}): LaunchSession {
  return makeLaunchSession({
    clientRedirectUri: REDIRECT,
    clientState: 's',
    clientId: CLIENT_ID,
    scope: SCOPE,
    patient: 'Patient/1005',
    authCodeHash: hashAuthCode(code),
    ...overrides,
  })
}

async function enrich(store: MemoryStore, code: string | undefined, sub = 'user-a') {
  return enrichTokenResponse(
    { tokenPayload: { sub }, clientId: CLIENT_ID, redirectUri: REDIRECT, code, grantedScope: SCOPE },
    { config, store },
  )
}

describe('launch context in the token response', () => {
  test('comes from the session that forwarded this exchange\'s code', async () => {
    const store = new MemoryStore()
    await store.set('k', session('code-a'))
    expect((await enrich(store, 'code-a')).patient).toBe('1005')
  })

  test('is never taken from another sign-in\'s session for the same client and redirect URI', async () => {
    const store = new MemoryStore()
    await store.set('k', session('code-a'))
    expect((await enrich(store, 'code-b', 'user-b')).patient).toBeUndefined()
    expect((await enrich(store, undefined, 'user-b')).patient).toBeUndefined()
    expect(await store.get('k')).not.toBeNull()
  })

  test('from a launch code applies only to the user it was issued to', async () => {
    const issued = new MemoryStore()
    await issued.set('k', session('code-a', { launchSub: 'user-a' }))
    expect((await enrich(issued, 'code-a', 'user-a')).patient).toBe('1005')

    const forwarded = new MemoryStore()
    await forwarded.set('k', session('code-a', { launchSub: 'user-a' }))
    expect((await enrich(forwarded, 'code-a', 'user-b')).patient).toBeUndefined()
  })
})

describe('appContext in the token response', () => {
  test('is returned exactly as the launch carried it', async () => {
    const store = new MemoryStore()
    const appContext = '{"field1":"value"}'
    await store.set('k', session('code-a', { appContext }))
    expect((await enrich(store, 'code-a')).appContext).toBe(appContext)
  })

  test('is absent when the launch carried none', async () => {
    const store = new MemoryStore()
    await store.set('k', session('code-a'))
    expect((await enrich(store, 'code-a')).appContext).toBeUndefined()
  })
})

describe('redeeming an authorization code', () => {
  const deps = (store: MemoryStore) => ({ config, store })

  test('refuses the proxy callback as redirect_uri, which would skip the comparison with the app\'s own', async () => {
    const result = await verifyCodeRedemption(
      { clientId: CLIENT_ID, redirectUri: 'https://proxy.example.com/auth/smart-callback', code: 'any' },
      deps(new MemoryStore()),
    )
    expect(result).toEqual({ ok: false, error: 'invalid_grant', description: expect.any(String) })
  })

  test('refuses the proxy callback however it is spelled', async () => {
    const spellings = [
      'https://PROXY.example.com/auth/smart-callback',
      'https://proxy.example.com/auth/smart-callback/',
      'https://proxy.example.com:443/auth/smart-callback?x=1',
    ]
    for (const redirectUri of spellings) {
      expect((await verifyCodeRedemption({ clientId: CLIENT_ID, redirectUri, code: 'c' }, deps(new MemoryStore()))).ok).toBe(false)
    }
  })

  test('refuses an intercepted code redeemed with another redirect_uri or by another client', async () => {
    const store = new MemoryStore()
    await store.set('k', session('code-a'))
    expect((await verifyCodeRedemption({ clientId: CLIENT_ID, redirectUri: 'https://evil.example.com/cb', code: 'code-a' }, deps(store))).ok).toBe(false)
    expect((await verifyCodeRedemption({ clientId: 'other-app', redirectUri: REDIRECT, code: 'code-a' }, deps(store))).ok).toBe(false)
    expect((await verifyCodeRedemption({ clientId: CLIENT_ID, redirectUri: undefined, code: 'code-a' }, deps(store))).ok).toBe(false)
  })

  test('accepts an intercepted code redeemed as it was issued', async () => {
    const store = new MemoryStore()
    await store.set('k', session('code-a'))
    expect(await verifyCodeRedemption({ clientId: CLIENT_ID, redirectUri: REDIRECT, code: 'code-a' }, deps(store))).toEqual({ ok: true })
  })

  test('leaves a code the proxy never saw to the IdP', async () => {
    expect(await verifyCodeRedemption({ clientId: CLIENT_ID, redirectUri: REDIRECT, code: 'unknown' }, deps(new MemoryStore()))).toEqual({ ok: true })
  })
})

describe('scope in the token response', () => {
  test('is never widened by a smart_scope claim', async () => {
    const enrichment = await enrichTokenResponse(
      { tokenPayload: { sub: 'u', smart_scope: 'patient/*.cruds system/*.*' }, clientId: CLIENT_ID, grantedScope: 'patient/*.rs' },
      { config, store: new MemoryStore() },
    )
    expect(Object.keys(enrichment)).not.toContain('scope')
  })
})

describe('the identity a Person sign-in chose', () => {
  const PERSON = 'https://fhir.example.com/Person/9'
  const FHIR_SCOPES = 'openid fhirUser user/*.rs'

  async function enrichAs(sessionFhirUser: string | undefined, grantedScope = FHIR_SCOPES, tokenFhirUser = PERSON) {
    const store = new MemoryStore()
    await store.set('k', session('code-a', { scope: grantedScope, patient: undefined, fhirUser: sessionFhirUser }))
    return enrichTokenResponse(
      { tokenPayload: { sub: 'user-a', fhirUser: tokenFhirUser }, clientId: CLIENT_ID, redirectUri: REDIRECT, code: 'code-a', grantedScope },
      { config, store },
    )
  }

  test('is the fhirUser of the token response, whichever role was chosen', async () => {
    expect((await enrichAs('Practitioner/2')).fhirUser).toBe('Practitioner/2')
    expect((await enrichAs('Patient/1')).fhirUser).toBe('Patient/1')
  })

  test('is absent while the session still names the Person, so the token endpoint resolves it', async () => {
    expect((await enrichAs(PERSON)).fhirUser).toBeUndefined()
    expect((await enrichAs(undefined)).fhirUser).toBeUndefined()
  })

  test('is withheld unless openid and fhirUser were granted', async () => {
    expect((await enrichAs('Practitioner/2', 'openid user/*.rs')).fhirUser).toBeUndefined()
  })

  test('is not invented for a token that never named a Person', async () => {
    expect((await enrichAs('Practitioner/2', FHIR_SCOPES, 'Patient/1')).fhirUser).toBeUndefined()
  })
})

describe('the identity a sign-in was issued for', () => {
  const UNNAMED = 'launch/patient patient/ImagingStudy.rs'

  async function issuedAs(overrides: Partial<LaunchSession>, tokenPayload: { sub: string; fhirUser?: string } = { sub: 'user-a' }) {
    const store = new MemoryStore()
    await store.set('k', session('code-a', { scope: UNNAMED, ...overrides }))
    return enrichTokenResponse(
      { tokenPayload, clientId: CLIENT_ID, redirectUri: REDIRECT, code: 'code-a', grantedScope: UNNAMED },
      { config, store },
    )
  }

  test('is kept for access control while fhirUser stays out of a response that did not grant it', async () => {
    const enrichment = await issuedAs({ fhirUser: 'Patient/1005', fhirUserSub: 'user-a' })
    expect(enrichment.issuedFhirUser).toBe('Patient/1005')
    expect(enrichment.fhirUser).toBeUndefined()
  })

  test('comes from an EHR launch bound to the same user', async () => {
    expect((await issuedAs({ fhirUser: 'Practitioner/7', launchSub: 'user-a', fhirUserSub: 'user-a' })).issuedFhirUser).toBe('Practitioner/7')
  })

  test('is never taken from a session that does not name the token\'s subject', async () => {
    expect((await issuedAs({ fhirUser: 'Patient/1005', fhirUserSub: 'user-b' })).issuedFhirUser).toBeUndefined()
    expect((await issuedAs({ fhirUser: 'Patient/1005', fhirUserSub: 'user-b', userSub: 'user-a' })).issuedFhirUser).toBeUndefined()
    expect((await issuedAs({ fhirUser: 'Patient/1005', userSub: 'user-a' })).issuedFhirUser).toBeUndefined()
    expect((await issuedAs({ fhirUser: 'Patient/1005' })).issuedFhirUser).toBeUndefined()
  })

  test('is the Person\'s chosen identity when the token names a Person', async () => {
    const enrichment = await issuedAs({ fhirUser: 'Patient/1005' }, { sub: 'user-a', fhirUser: 'Person/9' })
    expect(enrichment.issuedFhirUser).toBe('Patient/1005')
  })
})
