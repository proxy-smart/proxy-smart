// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach } from 'bun:test'
import { mockLoggerModule } from './helpers/mock-logger'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { formRequest, useTestEnv } from './helpers/test-env'
import { jsonResponse, stubKeycloakEndpoint } from './helpers/fake-fetch'
import { JWT_BEARER, mockAuthRouteModules, mockClientAssertions, type LoggedOAuthEvent } from './helpers/oauth-routes'

mockLoggerModule()
mockKcAdminFactory(async () => fakeKcAdmin().admin)

const loggedEvents: LoggedOAuthEvent[] = []
mockAuthRouteModules({ logEvent: (event) => loggedEvents.push(event) })
mockClientAssertions(async (_assertion, clientId = 'aihr-portal', options) => ({
  clientId,
  proxyAssertion: options?.signInCheck ? 'proxy-signed-sign-in-check' : 'proxy-signed',
}))

const keycloak = stubKeycloakEndpoint('token', () => jsonResponse({ error: 'invalid_grant', error_description: 'Code not valid' }, 400))

import { authRoutes } from '../src/routes/auth'
import { SIGN_IN_CHECK_HEADER } from '../src/routes/auth/oauth/shared'

const redeem = (form: Record<string, string>, check = true) => {
  const request = formRequest('/auth/token', { grant_type: 'authorization_code', code: crypto.randomUUID(), redirect_uri: 'https://app.test/callback', code_verifier: 'v'.repeat(43), ...form })
  if (check) request.headers.set(SIGN_IN_CHECK_HEADER, '1')
  return authRoutes.handle(request)
}

describe('sign-in health checks', () => {
  useTestEnv()

  beforeEach(() => {
    loggedEvents.length = 0
    keycloak.reset()
  })

  it('leaves the expected refusal of an authenticated check out of the event log', async () => {
    const res = await redeem({ client_id: 'aihr-portal', client_secret: 's' })

    expect(res.status).toBe(400)
    expect(loggedEvents).toHaveLength(0)
  })

  it('still records a check whose client could not authenticate', async () => {
    keycloak.reset(() => jsonResponse({ error: 'invalid_client', error_description: 'Invalid client credentials' }, 401))
    await redeem({ client_id: 'aihr-portal', client_secret: 'wrong' })

    expect(loggedEvents.map((event) => event.errorCode)).toEqual(['invalid_client'])
  })

  it('records an unauthenticated request that claims to be a check', async () => {
    await redeem({ client_id: 'public-app' })

    expect(loggedEvents.map((event) => event.errorCode)).toEqual(['invalid_grant'])
  })

  it('has the proxy sign a check assertion as a check, and every other code redemption as usual', async () => {
    const sentAssertion = async (check: boolean) => {
      await redeem({ client_id: 'aihr-portal', client_assertion_type: JWT_BEARER, client_assertion: 'client-signed' }, check)
      return keycloak.last().params.get('client_assertion')
    }

    expect(await sentAssertion(true)).toBe('proxy-signed-sign-in-check')
    expect(loggedEvents).toHaveLength(0)
    expect(await sentAssertion(false)).toBe('proxy-signed')
  })

  it('records a failed redemption that does not claim to be a check', async () => {
    await redeem({ client_id: 'aihr-portal', client_secret: 's' }, false)

    expect(loggedEvents.map((event) => event.errorCode)).toEqual(['invalid_grant'])
  })
})
