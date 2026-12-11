// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import {
  adminApiAudienceOf,
  adminTokenExchangeClientId,
  createAdminTokenExchanger,
  ensureAdminTokenExchangeClient,
  hasAdminApiAudience,
} from '../src/lib/admin-token-exchange'
import { AuthenticationError, ConfigurationError, TokenExchangeRefusedError } from '../src/lib/admin-utils'
import { fakeKcAdmin } from './helpers/keycloak-admin'

const MCP = 'https://proxy.example/mcp'
const ISSUER = 'https://auth.example/auth/realms/proxy-smart'
const ADMIN_API = 'https://auth.example/auth/admin/realms/proxy-smart'

type Answer = { status: number; body: object }

interface FakeKeycloak {
  tokenUrl: string
  forms: URLSearchParams[]
}

async function withKeycloak(answers: (call: number, form: URLSearchParams) => Answer, body: (kc: FakeKeycloak) => Promise<void>) {
  const forms: URLSearchParams[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = new URLSearchParams(await req.text())
      forms.push(form)
      const { status, body } = answers(forms.length, form)
      return Response.json(body, { status })
    },
  })
  try {
    await body({ tokenUrl: `http://localhost:${server.port}/realms/proxy-smart/protocol/openid-connect/token`, forms })
  } finally {
    await server.stop(true)
  }
}

const issued = (token: string, expiresIn = 300): Answer => ({ status: 200, body: { access_token: token, expires_in: expiresIn } })
const nowSeconds = () => Math.floor(Date.now() / 1000)
const mcpClaims = (exp = nowSeconds() + 300) => ({ iss: ISSUER, aud: MCP, exp })

function exchanger(kc: FakeKeycloak, secrets: (string | null)[] = ['s3cret']) {
  let reads = 0
  const instance = createAdminTokenExchanger({
    clientId: () => MCP,
    readSecret: async () => secrets[Math.min(reads++, secrets.length - 1)] ?? null,
    tokenUrl: () => kc.tokenUrl,
  })
  return { instance, reads: () => reads }
}

afterEach(() => {
  setSystemTime()
})

describe('adminApiAudienceOf', () => {
  it('derives the Admin API audience from the issuer, keeping a relative path', () => {
    expect(adminApiAudienceOf(ISSUER)).toBe(ADMIN_API)
    expect(adminApiAudienceOf('https://auth.example/realms/r')).toBe('https://auth.example/admin/realms/r')
    expect(adminApiAudienceOf('https://auth.example/oauth')).toBeNull()
  })

  it('finds the audience in a single or listed aud', () => {
    expect(hasAdminApiAudience({ iss: ISSUER, aud: ADMIN_API })).toBe(true)
    expect(hasAdminApiAudience({ iss: ISSUER, aud: ['account', ADMIN_API] })).toBe(true)
    expect(hasAdminApiAudience({ iss: ISSUER, aud: MCP })).toBe(false)
    expect(hasAdminApiAudience({ aud: ADMIN_API })).toBe(false)
  })
})

describe('createAdminTokenExchanger', () => {
  it('forwards a token that already carries the Admin API audience unchanged', async () => {
    await withKeycloak(() => issued('never'), async (kc) => {
      const { instance, reads } = exchanger(kc)
      expect(await instance.tokenFor('admin-ui-token', { iss: ISSUER, aud: [MCP, ADMIN_API] })).toBe('admin-ui-token')
      expect(kc.forms).toHaveLength(0)
      expect(reads()).toBe(0)
    })
  })

  it('forwards a token not issued for the exchange client unchanged', async () => {
    await withKeycloak(() => issued('never'), async (kc) => {
      const { instance } = exchanger(kc)
      expect(await instance.tokenFor('other', { iss: ISSUER, aud: 'https://fhir.example/R4' })).toBe('other')
      expect(kc.forms).toHaveLength(0)
    })
  })

  it('exchanges an MCP token as the exchange client and returns the issued token', async () => {
    await withKeycloak(() => issued('exchanged'), async (kc) => {
      const { instance } = exchanger(kc)
      expect(await instance.tokenFor('mcp-token', mcpClaims())).toBe('exchanged')
      const form = kc.forms[0]
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange')
      expect(form.get('client_id')).toBe(MCP)
      expect(form.get('client_secret')).toBe('s3cret')
      expect(form.get('subject_token')).toBe('mcp-token')
      expect(form.get('subject_token_type')).toBe('urn:ietf:params:oauth:token-type:access_token')
      expect(form.get('requested_token_type')).toBe('urn:ietf:params:oauth:token-type:access_token')
    })
  })

  it('reuses the exchanged token per subject token and exchanges a different one anew', async () => {
    await withKeycloak((call) => issued(`exchanged-${call}`), async (kc) => {
      const { instance, reads } = exchanger(kc)
      const [first, concurrent] = await Promise.all([
        instance.tokenFor('mcp-a', mcpClaims()),
        instance.tokenFor('mcp-a', mcpClaims()),
      ])
      expect(first).toBe('exchanged-1')
      expect(concurrent).toBe('exchanged-1')
      expect(await instance.tokenFor('mcp-a', mcpClaims())).toBe('exchanged-1')
      expect(await instance.tokenFor('mcp-b', mcpClaims())).toBe('exchanged-2')
      expect(kc.forms).toHaveLength(2)
      expect(reads()).toBe(1)
    })
  })

  it('keeps an exchanged token no longer than the subject token lives', async () => {
    await withKeycloak((call) => issued(`exchanged-${call}`, 3600), async (kc) => {
      const { instance } = exchanger(kc)
      const start = Date.now()
      const claims = mcpClaims(Math.floor(start / 1000) + 90)
      expect(await instance.tokenFor('mcp-a', claims)).toBe('exchanged-1')
      setSystemTime(new Date(start + 70_000))
      expect(await instance.tokenFor('mcp-a', claims)).toBe('exchanged-2')
    })
  })

  it('rereads the client secret once when Keycloak refuses the client credentials', async () => {
    await withKeycloak(
      (_call, form) => form.get('client_secret') === 'rotated'
        ? issued('exchanged')
        : { status: 401, body: { error: 'unauthorized_client', error_description: 'Invalid client or Invalid client credentials' } },
      async (kc) => {
        const { instance, reads } = exchanger(kc, ['stale', 'rotated'])
        expect(await instance.tokenFor('mcp-token', mcpClaims())).toBe('exchanged')
        expect(kc.forms).toHaveLength(2)
        expect(reads()).toBe(2)
      },
    )
  })

  it('reports a subject token Keycloak no longer accepts as an authentication failure', async () => {
    await withKeycloak(() => ({ status: 400, body: { error: 'invalid_request', error_description: 'Invalid token' } }), async (kc) => {
      const { instance } = exchanger(kc)
      await expect(instance.tokenFor('mcp-token', mcpClaims())).rejects.toBeInstanceOf(AuthenticationError)
    })
  })

  it.each([
    { status: 400, body: { error: 'invalid_request', error_description: 'Standard token exchange is not enabled for the requested client' } },
    { status: 403, body: { error: 'access_denied', error_description: 'Client is not within the token audience' } },
    { status: 401, body: { error: 'unauthorized_client' } },
  ])('reports a refusal of the exchange client ($status) as a configuration error without the token', async (answer) => {
    await withKeycloak(() => answer, async (kc) => {
      const { instance } = exchanger(kc)
      const error = await instance.tokenFor('mcp-secret-token', mcpClaims()).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(TokenExchangeRefusedError)
      expect(String(error)).not.toContain('mcp-secret-token')
      expect(String(error)).toContain(answer.body.error)
    })
  })

  it('does not call Keycloak when the exchange client has no secret, and retries the lookup next time', async () => {
    await withKeycloak(() => issued('exchanged'), async (kc) => {
      const { instance, reads } = exchanger(kc, [null, 's3cret'])
      await expect(instance.tokenFor('mcp-token', mcpClaims())).rejects.toBeInstanceOf(ConfigurationError)
      expect(kc.forms).toHaveLength(0)
      expect(await instance.tokenFor('mcp-token', mcpClaims())).toBe('exchanged')
      expect(reads()).toBe(2)
    })
  })
})

describe('ensureAdminTokenExchangeClient', () => {
  const scopes = ['kc-admin-api', 'roles', 'openid'].map((name) => ({ id: `id:${name}`, name }))

  it('creates a confidential exchange-only client named by the MCP resource URL', async () => {
    const kc = fakeKcAdmin({ realmScopes: scopes })
    await ensureAdminTokenExchangeClient(kc.admin)
    const [created] = kc.created
    expect(created.clientId).toBe(adminTokenExchangeClientId())
    expect(created.publicClient).toBe(false)
    expect(created.serviceAccountsEnabled).toBe(false)
    expect(created.standardFlowEnabled).toBe(false)
    expect(created.directAccessGrantsEnabled).toBe(false)
    expect(created.attributes?.['standard.token.exchange.enabled']).toBe('true')
    expect(created.defaultClientScopes).toContain('kc-admin-api')
  })

  it('repairs an existing client without recreating it', async () => {
    const clientId = adminTokenExchangeClientId()
    const kc = fakeKcAdmin({ clients: [{ id: 'x1', clientId, publicClient: false, attributes: {} }], realmScopes: scopes })
    await ensureAdminTokenExchangeClient(kc.admin)
    expect(kc.created).toHaveLength(0)
    expect(kc.updated[0].payload.attributes?.['standard.token.exchange.enabled']).toBe('true')
    expect(kc.defaultScopeNames()).toEqual(['kc-admin-api', 'roles', 'openid'])
  })

  it('leaves a public or self-onboarded client with that id alone', async () => {
    const clientId = adminTokenExchangeClientId()
    for (const client of [
      { id: 'x1', clientId, publicClient: true },
      { id: 'x2', clientId, publicClient: false, attributes: { dynamic_registration: 'true' } },
    ]) {
      const kc = fakeKcAdmin({ clients: [client], realmScopes: scopes })
      await ensureAdminTokenExchangeClient(kc.admin)
      expect(kc.created).toHaveLength(0)
      expect(kc.updated).toHaveLength(0)
      expect(kc.defaultScopes).toHaveLength(0)
    }
  })
})
