// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** keycloak#53261: an offline refresh comes back with every resource audience; the token endpoint rebinds it, never widens it. */

import { afterAll, describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { useSuiteEnv } from './helpers/test-env'

const PROXY_BASE = 'https://proxy.example'
const MCP = `${PROXY_BASE}/mcp`
const FHIR = `${PROXY_BASE}/proxy-smart-backend/hapi/R4`
const WIDENED = ['mcp-resource-server', 'fhir-resource-server', 'realm-management', 'admin-ui', 'account']

const jwt = (claims: Record<string, unknown>) =>
  ['{"alg":"none"}', JSON.stringify(claims)].map((part) => Buffer.from(part).toString('base64url')).join('.') + '.sig'

const SubjectClaims = z.object({ answerAud: z.unknown().optional() })

const forms: URLSearchParams[] = []
const formsFor = (subject: string) => forms.filter((form) => form.get('subject_token') === subject)
/** The fake token endpoint answers with the aud the subject token asks for in `answerAud`, so concurrent tests stay apart. */
const keycloak = Bun.serve({
  port: 0,
  async fetch(req) {
    const form = new URLSearchParams(await req.text())
    forms.push(form)
    const payload = SubjectClaims.parse(JSON.parse(Buffer.from((form.get('subject_token') ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}'))
    return Response.json({ access_token: jwt({ aud: payload.answerAud ?? MCP, azp: 'mcp-resource-server' }), expires_in: 300 })
  },
})

useSuiteEnv({ BASE_URL: PROXY_BASE, MCP_ENDPOINT_PATH: '/mcp', KEYCLOAK_BASE_URL: `http://localhost:${keycloak.port}`, KEYCLOAK_REALM: 'proxy-smart' })

const kc = fakeKcAdmin({
  clients: [{ id: 'm1', clientId: 'mcp-resource-server', publicClient: false, enabled: true, attributes: { resource_url: MCP } }],
  realmScopes: [{ id: 'id:openid', name: 'openid' }],
})
const addedMappers: (string | undefined)[] = []
kc.admin.clients.getClientSecret = async () => ({ type: 'secret', value: 'rebind-secret' })
kc.admin.clients.listProtocolMappers = async () => addedMappers.map((name) => ({ name }))
kc.admin.clients.addProtocolMapper = async (_query, mapper) => {
  addedMappers.push(mapper.name)
}
mockKcAdminFactory(async () => kc.admin)

const { bindRefreshedToken, rebindDecision, rebindToResource } = await import('../src/lib/resource-rebind')
const { AuthenticationError, ConfigurationError } = await import('../src/lib/admin-utils')

afterAll(async () => {
  await keycloak.stop(true)
})

describe('rebindDecision', () => {
  it('keeps a token Keycloak bound to the grant\'s resource', () => {
    expect(rebindDecision({ bound: MCP, aud: MCP })).toEqual({ action: 'keep' })
    expect(rebindDecision({ bound: MCP, requested: MCP, aud: [MCP] })).toEqual({ action: 'keep' })
  })

  it('rebinds a widened token to the resource its grant was bound to, asked for or not', () => {
    expect(rebindDecision({ bound: MCP, aud: WIDENED })).toEqual({ action: 'rebind', resource: MCP })
    expect(rebindDecision({ bound: `${MCP}/`, requested: MCP, aud: WIDENED })).toEqual({ action: 'rebind', resource: MCP })
    expect(rebindDecision({ bound: MCP, aud: [MCP, 'admin-ui'] })).toEqual({ action: 'rebind', resource: MCP })
  })

  it('refuses a resource the grant is not bound to, so no other app can obtain an MCP token', () => {
    expect(rebindDecision({ requested: MCP, aud: WIDENED }).action).toBe('refuse')
    expect(rebindDecision({ bound: MCP, requested: `${PROXY_BASE}/other`, aud: WIDENED }).action).toBe('refuse')
  })

  it('leaves resources it does not rebind as Keycloak issued them', () => {
    expect(rebindDecision({ bound: FHIR, aud: WIDENED })).toEqual({ action: 'keep' })
    expect(rebindDecision({ bound: FHIR, requested: MCP, aud: WIDENED })).toEqual({ action: 'keep' })
    expect(rebindDecision({ aud: WIDENED })).toEqual({ action: 'keep' })
  })
})

describe('rebindToResource', () => {
  it('exchanges the widened token as the resource client and returns a token whose aud is exactly the resource', async () => {
    const subject = jwt({ aud: WIDENED, exp: Math.floor(Date.now() / 1000) + 600 })
    const rebound = await rebindToResource(subject, MCP)
    expect(rebound.token.split('.')).toHaveLength(3)
    expect(formsFor(subject)).toHaveLength(1)
    const [form] = formsFor(subject)
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange')
    expect(form.get('client_id')).toBe('mcp-resource-server')
    expect(form.get('client_secret')).toBe('rebind-secret')
    expect(form.get('subject_token')).toBe(subject)
    expect(form.get('audience')).toBeNull()
    const repaired = kc.updated.find((u) => u.id === 'm1')?.payload
    expect(repaired?.fullScopeAllowed).toBe(true)
    expect(repaired?.attributes?.['standard.token.exchange.enabled']).toBe('true')
    expect(addedMappers).toEqual(['rebind-resource-audience', 'rebind-realm-roles', 'rebind-client-roles'])
  })

  it('refuses a token that does not name the resource client, without calling Keycloak', async () => {
    const subject = jwt({ aud: ['admin-ui'] })
    await expect(rebindToResource(subject, MCP)).rejects.toBeInstanceOf(AuthenticationError)
    expect(formsFor(subject)).toHaveLength(0)
  })

  it('fails closed when Keycloak answers with any other audience', async () => {
    await expect(rebindToResource(jwt({ aud: WIDENED, answerAud: [MCP, 'realm-management'] }), MCP)).rejects.toBeInstanceOf(ConfigurationError)
  })
})

describe('bindRefreshedToken', () => {
  it('returns the rebound token for a widened MCP refresh and a refusal for an unbound one', async () => {
    const widened = jwt({ aud: WIDENED })
    const rebound = await bindRefreshedToken(widened, { bound: MCP, requested: MCP })
    expect(rebound.ok && rebound.token?.token).toBeTruthy()
    expect(await bindRefreshedToken(widened, { requested: MCP })).toMatchObject({ ok: false })
    expect(await bindRefreshedToken(widened, { bound: FHIR })).toEqual({ ok: true })
  })
})
