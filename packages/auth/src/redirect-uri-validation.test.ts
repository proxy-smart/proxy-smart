/**
 * redirect-uri-validation.test.ts — TDD (security)
 *
 * VULN 1 (CRITICAL): Authorization-code theft via unvalidated redirect_uri.
 *
 * The SMART authorize interceptor stored the client's raw `redirect_uri` and
 * later forwarded the auth code to it without ever validating it against the
 * client's registered redirect URIs. Because the interceptor overwrites the
 * redirect_uri sent to Keycloak with the proxy's own callback, Keycloak never
 * validated the real client URI either — so there was zero redirect_uri
 * validation in the whole SMART path.
 *
 * Fix: inject `getRegisteredRedirectUris(clientId)` into the authorize handler
 * and the callback handler; validate `redirect_uri` by EXACT match (RFC 6749
 * §3.1.2) BEFORE storing/forwarding. Reject with an OAuth error otherwise.
 *
 * These tests assert SECURE behavior — they fail (red) on the pre-fix code.
 */

import { describe, test, expect } from 'bun:test'
import { handleAuthorize } from './authorize-interceptor'
import { handleCallback, type CallbackParams } from './callback-handler'
import { DEFAULT_CALLBACK_PATH, isProxyRoot, isRedirectUriRegistered, resolvePostLogoutUri, resolveClientHomeUrl } from './redirect-uri'
import { MemoryStore } from './stores/memory'
import {
  TEST_REDIRECT_URI,
  makeAuthorizeDeps,
  makeAuthorizeParams,
  makeCallbackDeps,
  makeLaunchSession,
  testProxyConfig,
} from './test-fixtures'

const BASE_CONFIG = testProxyConfig({ callbackPath: DEFAULT_CALLBACK_PATH })
const ATTACKER_REDIRECT = 'https://attacker.evil/steal'
const AUD = 'https://proxy.example.com/proxy-smart-backend/hapi/R4'
const ALLOWLIST = { config: BASE_CONFIG, redirectUris: [TEST_REDIRECT_URI] }
const SESSION = { needsPatientPicker: false, patient: 'Patient/123' }

describe('VULN 1 — authorize: redirect_uri allowlist validation', () => {
  test('rejects an authorize request whose redirect_uri is NOT registered', async () => {
    const store = new MemoryStore()
    const deps = makeAuthorizeDeps(store, ALLOWLIST)

    const { result, sessionKey } = await handleAuthorize(
      makeAuthorizeParams({ redirect_uri: ATTACKER_REDIRECT, aud: AUD }),
      deps,
    )

    // SECURE: must error out, must NOT create a session, must NOT redirect to KC.
    expect(result.type).toBe('error')
    expect(result.type === 'error' && result.status).toBe(400)
    expect(result.type === 'error' && result.error).toBe('invalid_request')
    expect(sessionKey).toBeUndefined()
    expect(await store.size()).toBe(0)
  })

  test('does not leak a redirect to the attacker host', async () => {
    const store = new MemoryStore()
    const deps = makeAuthorizeDeps(store, ALLOWLIST)

    const { result } = await handleAuthorize(makeAuthorizeParams({ redirect_uri: ATTACKER_REDIRECT, aud: AUD }), deps)

    if (result.type === 'redirect') {
      expect(result.url).not.toContain('attacker.evil')
    }
    expect(result.type).toBe('error')
  })

  test('accepts a registered redirect_uri and proceeds normally (no regression)', async () => {
    const store = new MemoryStore()
    const deps = makeAuthorizeDeps(store, ALLOWLIST)

    const { result, sessionKey } = await handleAuthorize(
      makeAuthorizeParams({ redirect_uri: TEST_REDIRECT_URI, aud: AUD }),
      deps,
    )

    expect(result.type).toBe('redirect')
    expect(sessionKey).toBeDefined()
    const session = await store.get(sessionKey!)
    expect(session).not.toBeNull()
    expect(session!.clientRedirectUri).toBe(TEST_REDIRECT_URI)

    // The redirect to KC must use the proxy callback (interception preserved).
    if (result.type === 'redirect') {
      const kcUrl = new URL(result.url)
      expect(kcUrl.searchParams.get('redirect_uri')).toBe(
        `${BASE_CONFIG.baseUrl}${BASE_CONFIG.callbackPath}`,
      )
    }
  })

  test('exact-match only: a registered-prefix attacker URI is rejected', async () => {
    const store = new MemoryStore()
    const deps = makeAuthorizeDeps(store, ALLOWLIST)

    // Open-redirect style: same prefix, different effective destination.
    const sneaky = `${TEST_REDIRECT_URI}.attacker.evil/cb`
    const { result } = await handleAuthorize(makeAuthorizeParams({ redirect_uri: sneaky, aud: AUD }), deps)

    expect(result.type).toBe('error')
    expect(await store.size()).toBe(0)
  })

  test('when no validator is injected, behaviour is unchanged (backward compatible)', async () => {
    const store = new MemoryStore()
    const deps = makeAuthorizeDeps(store, { config: BASE_CONFIG })

    const { result, sessionKey } = await handleAuthorize(
      makeAuthorizeParams({ redirect_uri: TEST_REDIRECT_URI, aud: AUD }),
      deps,
    )

    // No validator → no allowlist enforcement (consumers opt in by injecting it).
    expect(result.type).toBe('redirect')
    expect(sessionKey).toBeDefined()
  })
})

describe('VULN 1 — callback: defense-in-depth redirect_uri re-validation', () => {
  test('rejects forwarding the auth code to an unregistered clientRedirectUri', async () => {
    const store = new MemoryStore()
    // A session that somehow carries an attacker redirect (e.g. pre-fix poisoning).
    await store.set('session-key', makeLaunchSession({ ...SESSION, clientRedirectUri: ATTACKER_REDIRECT }))

    const deps = makeCallbackDeps(store, ALLOWLIST)

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    // SECURE: must NOT redirect the code to the attacker host.
    expect(result.type).toBe('error')
    if (result.type === 'redirect') {
      expect(result.url).not.toContain('attacker.evil')
    }
  })

  test('rejects forwarding an IdP error to an unregistered clientRedirectUri', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, clientRedirectUri: ATTACKER_REDIRECT }))

    const deps = makeCallbackDeps(store, ALLOWLIST)

    const params: CallbackParams = {
      state: 'session-key',
      error: 'access_denied',
      error_description: 'User denied',
    }
    const { result } = await handleCallback(params, deps)

    expect(result.type).toBe('error')
    if (result.type === 'redirect') {
      expect(result.url).not.toContain('attacker.evil')
    }
  })

  test('forwards the code normally when clientRedirectUri is registered', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, clientRedirectUri: TEST_REDIRECT_URI }))

    const deps = makeCallbackDeps(store, ALLOWLIST)

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    expect(result.type).toBe('redirect')
    if (result.type === 'redirect') {
      expect(result.url).toContain('app.example.com/callback')
      expect(result.url).toContain('code=auth-code-123')
    }
  })
})

describe('isRedirectUriRegistered — Keycloak-compatible matching (exact + trailing wildcard)', () => {
  test('exact match', async () => {
    expect(isRedirectUriRegistered('https://app.example.com/cb', ['https://app.example.com/cb'])).toBe(true)
  })

  test('trailing wildcard matches any path suffix (the dicom-viewer "/*" case)', async () => {
    const reg = ['https://dicom.beta.maxhealth.tech/*']
    expect(isRedirectUriRegistered('https://dicom.beta.maxhealth.tech/callback', reg)).toBe(true)
    expect(isRedirectUriRegistered('https://dicom.beta.maxhealth.tech/cb?x=1', reg)).toBe(true)
    // Keycloak also matches the bare origin for a path wildcard.
    expect(isRedirectUriRegistered('https://dicom.beta.maxhealth.tech', reg)).toBe(true)
  })

  test('trailing wildcard does NOT cross the host boundary', async () => {
    const reg = ['https://app.example.com/*']
    expect(isRedirectUriRegistered('https://app.example.com.evil/cb', reg)).toBe(false)
    expect(isRedirectUriRegistered('https://evil.com/https://app.example.com/', reg)).toBe(false)
  })

  test('a registration WITHOUT a wildcard stays strictly exact (no prefix bypass)', async () => {
    const reg = ['https://app.example.com/cb']
    expect(isRedirectUriRegistered('https://app.example.com/cb.attacker.evil/x', reg)).toBe(false)
    expect(isRedirectUriRegistered('https://app.example.com/cb/extra', reg)).toBe(false)
  })

  test('empty allowlist rejects everything', async () => {
    expect(isRedirectUriRegistered('https://app.example.com/cb', [])).toBe(false)
  })

  test('a loopback port wildcard keeps the host: userinfo cannot move the redirect elsewhere', async () => {
    const reg = ['http://localhost:*']
    expect(isRedirectUriRegistered('http://localhost:5173/callback', reg)).toBe(true)
    expect(isRedirectUriRegistered('http://localhost:@evil.example/cb', reg)).toBe(false)
    expect(isRedirectUriRegistered('http://localhost:80@evil.example/cb', reg)).toBe(false)
    expect(isRedirectUriRegistered('http://localhost:5173.evil.example/cb', reg)).toBe(false)
  })

  test('a port wildcard is honoured only for loopback hosts (RFC 8252 §7.3)', async () => {
    expect(isRedirectUriRegistered('https://app.example.com:8443/cb', ['https://app.example.com:*'])).toBe(false)
  })

  test('a path wildcard cannot be left with dot segments', async () => {
    const reg = ['https://app.example.com/apps/portal/*']
    expect(isRedirectUriRegistered('https://app.example.com/apps/portal/callback', reg)).toBe(true)
    expect(isRedirectUriRegistered('https://app.example.com/apps/portal/../admin/cb', reg)).toBe(false)
    expect(isRedirectUriRegistered('https://app.example.com/apps/portal/%2e%2e/admin/cb', reg)).toBe(false)
  })

  test('a path wildcard refuses userinfo in the candidate', async () => {
    expect(isRedirectUriRegistered('https://user@app.example.com/cb', ['https://app.example.com/*'])).toBe(false)
  })
})

describe('resolvePostLogoutUri', () => {
  const BASE = 'https://proxy.example.com'

  test('an unregistered requested URI is refused, not honoured', async () => {
    // Otherwise /logout is an open redirect: ?post_logout_redirect_uri=https://evil.example
    expect(
      resolvePostLogoutUri({ baseUrl: BASE, requested: 'https://evil.example/', registered: ['https://app.example.com/*'] }),
    ).toBe('https://proxy.example.com/')
  })

  test('a registered requested URI is honoured', async () => {
    expect(
      resolvePostLogoutUri({ baseUrl: BASE, requested: 'https://app.example.com/cb', registered: ['https://app.example.com/*'] }),
    ).toBe('https://app.example.com/cb')
  })

  test('a session URI wins, and only its origin is used', async () => {
    expect(
      resolvePostLogoutUri({ baseUrl: BASE, sessionRedirectUri: 'https://app.example.com/callback?x=1' }),
    ).toBe('https://app.example.com')
  })

  test('the session URI is not overridden by a hostile request param', async () => {
    expect(
      resolvePostLogoutUri({
        baseUrl: BASE,
        sessionRedirectUri: 'https://app.example.com/callback',
        requested: 'https://evil.example/',
      }),
    ).toBe('https://app.example.com')
  })

  const SESSION = 'https://apps.example.com/apps/consent/callback?code=1'

  test('a session returns to the outermost registered page above its redirect', async () => {
    const at = (registered: string[]) => resolvePostLogoutUri({ baseUrl: BASE, sessionRedirectUri: SESSION, registered })
    expect(at([SESSION, 'https://apps.example.com/apps/consent/'])).toBe('https://apps.example.com/apps/consent/')
    expect(at(['https://apps.example.com/apps/consent/*'])).toBe('https://apps.example.com/apps/consent/')
    expect(at(['https://apps.example.com/', 'https://apps.example.com/apps/consent/'])).toBe('https://apps.example.com/')
    expect(at(['https://apps.example.com/*'])).toBe('https://apps.example.com/')
  })

  test('a session whose app registered no page above its redirect returns to the origin', async () => {
    expect(
      resolvePostLogoutUri({
        baseUrl: BASE,
        sessionRedirectUri: SESSION,
        registered: ['https://apps.example.com/apps/consent/callback', 'https://apps.example.com/apps/other/', 'https://evil.example/apps/'],
      }),
    ).toBe('https://apps.example.com')
  })

  test('nothing usable lands on the proxy, never undefined', async () => {
    expect(resolvePostLogoutUri({ baseUrl: BASE })).toBe('https://proxy.example.com/')
    expect(resolvePostLogoutUri({ baseUrl: 'https://proxy.example.com/' })).toBe('https://proxy.example.com/')
  })

  test('a malformed session URI falls back rather than throwing', async () => {
    expect(resolvePostLogoutUri({ baseUrl: BASE, sessionRedirectUri: 'not-a-url' })).toBe('https://proxy.example.com/')
  })
})

/**
 * The Home URL Keycloak's error page offers as "Back to application".
 *
 * No client-creation path ever set it, so `client.baseUrl` was empty for every client and the
 * theme's fallback — the proxy's own origin — took the link. A login that failed in the broker
 * offered the user Proxy Smart's front page instead of the app they came from.
 */
describe('resolveClientHomeUrl', () => {
  const PROXY = 'https://proxy.example.com'

  test('prefers the registered client_uri, which is the app home by definition', async () => {
    expect(
      resolveClientHomeUrl({
        clientUri: 'https://app.example.com/welcome',
        redirectUris: ['https://other.example.com/cb'],
        proxyBaseUrl: PROXY,
      }),
    ).toBe('https://app.example.com/welcome')
  })

  test('falls back to a redirect origin, since the browser already goes there', async () => {
    expect(
      resolveClientHomeUrl({ redirectUris: ['https://app.example.com/auth/cb'], proxyBaseUrl: PROXY }),
    ).toBe('https://app.example.com')
  })

  test('never answers with the proxy itself, which is the dead end being fixed', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: [`${PROXY}/auth/smart-callback`],
        proxyBaseUrl: PROXY,
      }),
    ).toBeUndefined()
  })

  test('skips the proxy callback to reach the app behind it', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: [`${PROXY}/auth/smart-callback`, 'https://app.example.com/cb'],
        proxyBaseUrl: PROXY,
      }),
    ).toBe('https://app.example.com')
  })

  test('a path wildcard still names the app origin it is anchored to', async () => {
    expect(
      resolveClientHomeUrl({ redirectUris: ['https://app.example.com/*'], proxyBaseUrl: PROXY }),
    ).toBe('https://app.example.com')
  })

  test('a wildcard that is not a whole path segment names no destination', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: ['https://app.example.com*', 'https://*.example.com/*', 'https://app.example.com/cb*'],
        proxyBaseUrl: PROXY,
      }),
    ).toBeUndefined()
  })

  test('prefers the SMART launch URL over any redirect origin', async () => {
    expect(
      resolveClientHomeUrl({
        launchUrl: 'https://app.example.com',
        redirectUris: ['https://other.example.com/cb'],
        proxyBaseUrl: PROXY,
      }),
    ).toBe('https://app.example.com/')
  })

  test('skips a proxy callback on a previous proxy host, which is not the app either', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: ['https://old-proxy.example.org/auth/smart-callback', 'https://app.example.com/*', `${PROXY}/auth/smart-callback`],
        proxyBaseUrl: PROXY,
      }),
    ).toBe('https://app.example.com')
  })

  test('rejects a non-http scheme, so a native client cannot put javascript: on the page', async () => {
    expect(
      resolveClientHomeUrl({ clientUri: 'javascript:alert(1)', redirectUris: ['myapp://cb'] }),
    ).toBeUndefined()
  })

  test('undefined when there is nothing to offer, so no link beats a wrong one', async () => {
    expect(resolveClientHomeUrl({})).toBeUndefined()
    expect(resolveClientHomeUrl({ clientUri: 'not-a-url', redirectUris: [] })).toBeUndefined()
  })
})

describe('isProxyRoot', () => {
  const PROXY_URLS = ['https://api.proxy.example.com', 'https://proxy.example.com']

  test('the API host and the public site root are the proxy, never an app home', async () => {
    expect(isProxyRoot('https://proxy.example.com', PROXY_URLS)).toBe(true)
    expect(isProxyRoot('https://proxy.example.com/', PROXY_URLS)).toBe(true)
    expect(isProxyRoot('https://api.proxy.example.com', PROXY_URLS)).toBe(true)
  })

  test('an app served under a proxy path is a real home', async () => {
    expect(isProxyRoot('https://proxy.example.com/apps/patient-portal', PROXY_URLS)).toBe(false)
  })

  test('another host is not the proxy', async () => {
    expect(isProxyRoot('https://app.example.com', PROXY_URLS)).toBe(false)
    expect(isProxyRoot(undefined, PROXY_URLS)).toBe(false)
  })
})

describe('resolveClientHomeUrl for apps the proxy serves and loopback dev URLs', () => {
  const PROXY = 'https://proxy.example.com'

  test('an app served under a proxy path is its own home', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: [`${PROXY}/apps/consent/*`, `${PROXY}/auth/smart-callback`],
        proxyBaseUrl: PROXY,
      }),
    ).toBe(`${PROXY}/apps/consent/`)
  })

  test('an app served under a proxy path may register its start page exactly', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: [`${PROXY}/auth/smart-callback`, `${PROXY}/apps/consent/callback`, `${PROXY}/apps/consent/`],
        proxyBaseUrl: PROXY,
      }),
    ).toBe(`${PROXY}/apps/consent/`)
    expect(resolveClientHomeUrl({ redirectUris: [`${PROXY}/`], proxyBaseUrl: PROXY })).toBeUndefined()
  })

  test('an exact redirect on the proxy host is still a callback, not a home', async () => {
    expect(resolveClientHomeUrl({ redirectUris: [`${PROXY}/apps/consent/callback`], proxyBaseUrl: PROXY })).toBeUndefined()
  })

  test('a loopback redirect is no home for a deployment reached over the network', async () => {
    expect(
      resolveClientHomeUrl({ redirectUris: ['http://localhost:5174/*', 'https://app.example.com/*'], proxyBaseUrl: PROXY }),
    ).toBe('https://app.example.com')
    expect(resolveClientHomeUrl({ launchUrl: 'http://localhost:5174/', proxyBaseUrl: PROXY })).toBeUndefined()
  })

  test('a loopback redirect stays the home of a deployment that is itself on loopback', async () => {
    expect(
      resolveClientHomeUrl({ redirectUris: ['http://localhost:5174/*'], proxyBaseUrl: 'http://localhost:8445' }),
    ).toBe('http://localhost:5174')
  })
})

describe('resolveClientHomeUrl with a public site URL', () => {
  test('skips a redirect origin that is the proxy site root', async () => {
    expect(
      resolveClientHomeUrl({
        redirectUris: ['https://proxy.example.com/cb', 'https://app.example.com/*'],
        proxyBaseUrl: 'https://api.proxy.example.com',
        proxySiteUrl: 'https://proxy.example.com',
      }),
    ).toBe('https://app.example.com')
  })
})
