// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * GET /auth/logout — sign-out must end the Keycloak session even when the server cannot.
 */
import { fakeFetch } from './helpers/fake-fetch'
import { describe, it, expect, beforeEach, mock } from 'bun:test'
import { mockLoggerModule } from './helpers/mock-logger'
import { mockKcAdminFactory } from './helpers/keycloak-admin'

mockLoggerModule()
mock.module('@/lib/oauth-metrics-logger', () => ({
  oauthMetricsLogger: { logEvent: async () => {} },
}))

const kcLogoutCalls: string[] = []
let kcLogoutStatus = 204
globalThis.fetch = fakeFetch(async (url: string) => {
    kcLogoutCalls.push(String(url))
    return new Response(null, { status: kcLogoutStatus })
  })

const APP_CLIENT = 'patient-portal'
const APP_HOME = 'https://app.example.com/'
const UPSTREAM_ALIAS = 'upstream'
const UPSTREAM_LOGOUT = 'https://idp.example.com/logout'

interface Provider { enabled: boolean; providerId: string; config: Record<string, string> }
const providers = new Map<string, Provider>()

const adminLogouts: string[] = []
mockKcAdminFactory(async () => ({
  users: { logout: async ({ id }: { id: string }) => { adminLogouts.push(id) } },
  identityProviders: { findOne: async ({ alias }: { alias: string }) => providers.get(alias) },
}))

mock.module('@/lib/smart-client-config-cache', () => ({
  getRegisteredRedirectUris: async (clientId: string) => (clientId === APP_CLIENT ? [APP_HOME] : []),
  getPreferredIdentityProvider: async (clientId: string) => (clientId === APP_CLIENT ? UPSTREAM_ALIAS : undefined),
  getClientHomeUrl: async () => undefined,
  getRequiredAcr: async () => undefined,
  getClientUserRestrictions: async () => ({ allowedFhirUserTypes: [], requiredRoles: [] }),
  getSmartClientConfig: async () => ({ redirectUris: [] }),
  invalidateClientConfig: () => {},
  clearClientConfigCache: () => {},
}))

process.env.BASE_URL = 'http://localhost:8445'
process.env.KEYCLOAK_BASE_URL = 'http://localhost:8080'
process.env.KEYCLOAK_REALM = 'smart-health'
process.env.SMART_LAUNCH_SECRET = 'test-launch-secret-32-bytes-long!'

const { authRoutes } = await import('@/routes/auth')
const { smartStore } = await import('@/routes/auth/smart-proxy-setup')

const KC_END_SESSION = 'http://localhost:8080/realms/smart-health/protocol/openid-connect/logout'

async function logout(query = ''): Promise<string> {
  const res = await authRoutes.handle(new Request(`http://localhost:8445/auth/logout${query}`))
  expect(res.status).toBe(302)
  return res.headers.get('location') ?? ''
}

describe('GET /auth/logout', () => {
  beforeEach(() => {
    kcLogoutCalls.length = 0
    adminLogouts.length = 0
    kcLogoutStatus = 204
  })

  it('hands the browser to Keycloak when there is nothing to log out with server-side', async () => {
    expect(await logout()).toStartWith(KC_END_SESSION)
  })

  it('hands the browser to Keycloak when the launch session is already gone', async () => {
    // The error-page case: the button carries a state the store no longer holds.
    expect(await logout('?state=expired-session-key')).toStartWith(KC_END_SESSION)
    expect(adminLogouts).toEqual([])
  })

  it('ends the session through the admin API when the launch session knows the user', async () => {
    await smartStore.set('live-key', {
      clientRedirectUri: 'https://app.example.com/callback',
      clientState: 's',
      clientId: 'patient-portal',
      scope: 'openid',
      userSub: 'user-123',
      createdAt: Date.now(),
    })

    const location = await logout('?state=live-key')

    expect(adminLogouts).toEqual(['user-123'])
    expect(location).not.toStartWith(KC_END_SESSION)
  })

  it('ends the session server-side with a usable id_token_hint', async () => {
    const hint = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}`
    const location = await logout(`?id_token_hint=${hint}`)

    expect(kcLogoutCalls.some((url) => url.includes('id_token_hint='))).toBe(true)
    expect(location).not.toStartWith(KC_END_SESSION)
  })

  it('passes the id_token_hint on when Keycloak refuses the server-side logout', async () => {
    // Without the hint Keycloak shows its "Do you want to log out?" confirmation.
    kcLogoutStatus = 400
    const hint = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}`
    const location = new URL(await logout(`?id_token_hint=${hint}&client_id=patient-portal`))

    expect(location.href).toStartWith(KC_END_SESSION)
    expect(location.searchParams.get('id_token_hint')).toBe(hint)
    expect(location.searchParams.get('client_id')).toBe('patient-portal')
  })
})

describe('the return address given to Keycloak', () => {
  const HINT = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}`
  const returnAddress = (url: string) => new URL(url).searchParams.get('post_logout_redirect_uri')

  beforeEach(() => {
    kcLogoutCalls.length = 0
    kcLogoutStatus = 204
  })

  it('is left out when the client registered none, so Keycloak confirms instead of failing', async () => {
    for (const query of ['', '&post_logout_redirect_uri=https://elsewhere.example.com/']) {
      const location = await logout(`?client_id=${APP_CLIENT}${query}`)
      expect(location).toStartWith(KC_END_SESSION)
      expect(new URL(location).searchParams.get('client_id')).toBe(APP_CLIENT)
      expect(returnAddress(location)).toBeNull()
    }
  })

  it('is the requested one when the client registered it', async () => {
    const location = await logout(`?${new URLSearchParams({ client_id: APP_CLIENT, post_logout_redirect_uri: APP_HOME })}`)
    expect(returnAddress(location)).toBe(APP_HOME)
  })

  it('follows the same rule when the proxy ends the session itself', async () => {
    await logout(`?id_token_hint=${HINT}&client_id=${APP_CLIENT}`)
    await logout(`?${new URLSearchParams({ id_token_hint: HINT, client_id: APP_CLIENT, post_logout_redirect_uri: APP_HOME })}`)
    expect(kcLogoutCalls.map(returnAddress)).toEqual([null, APP_HOME])
  })
})

describe('sign-out at the brokered identity provider', () => {
  const HINT = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}`
  const appSignOut = () => logout(`?${new URLSearchParams({ id_token_hint: HINT, client_id: APP_CLIENT, post_logout_redirect_uri: APP_HOME })}`)
  const signedOut = (state: string) => authRoutes.handle(new Request(`http://localhost:8445/auth/signed-out?state=${state}`))
  const oidcProvider = (config: Record<string, string>): Provider =>
    ({ enabled: true, providerId: 'oidc', config: { clientId: 'proxy', logoutUrl: UPSTREAM_LOGOUT, ...config } })

  beforeEach(async () => {
    kcLogoutStatus = 204
    providers.clear()
    const { forgetUpstreamSignOutEndpoints } = await import('@/lib/upstream-sign-out')
    forgetUpstreamSignOutEndpoints()
  })

  it('goes straight back to the app when the provider did not ask for the browser', async () => {
    providers.set(UPSTREAM_ALIAS, oidcProvider({}))
    expect(await appSignOut()).toBe(APP_HOME)
  })

  it('takes the browser through the provider, which returns it to the app', async () => {
    providers.set(UPSTREAM_ALIAS, oidcProvider({ browserSignOut: 'true' }))

    const upstream = new URL(await appSignOut())
    expect(`${upstream.origin}${upstream.pathname}`).toBe(UPSTREAM_LOGOUT)
    expect(upstream.searchParams.get('client_id')).toBe('proxy')
    expect(upstream.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:8445/auth/signed-out')

    const back = await signedOut(upstream.searchParams.get('state') ?? '')
    expect(back.status).toBe(302)
    expect(back.headers.get('location')).toBe(APP_HOME)
  })

  it('returns a browser to the app once, and an unknown return to the proxy', async () => {
    providers.set(UPSTREAM_ALIAS, oidcProvider({ browserSignOut: 'true' }))
    const state = new URL(await appSignOut()).searchParams.get('state') ?? ''
    await signedOut(state)

    for (const replayed of [state, 'never-issued']) {
      expect((await signedOut(replayed)).headers.get('location')).toBe('http://localhost:8445/')
    }
  })

  it('skips a provider that is disabled or has no sign-out address', async () => {
    providers.set(UPSTREAM_ALIAS, { ...oidcProvider({ browserSignOut: 'true' }), enabled: false })
    expect(await appSignOut()).toBe(APP_HOME)

    const { forgetUpstreamSignOutEndpoints } = await import('@/lib/upstream-sign-out')
    forgetUpstreamSignOutEndpoints()
    providers.set(UPSTREAM_ALIAS, { enabled: true, providerId: 'oidc', config: { clientId: 'proxy', browserSignOut: 'true' } })
    expect(await appSignOut()).toBe(APP_HOME)
  })
})
