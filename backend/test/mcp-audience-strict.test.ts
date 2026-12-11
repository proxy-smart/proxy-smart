// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** /mcp admits only tokens issued for it (RFC 8707); a widened token naming admin-ui or the resource client is refused. */

import { describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { useSuiteEnv } from './helpers/test-env'
import { signTestToken } from './helpers/jwt-test-keys'
import { mockCorsOriginsModule } from './helpers/cors-origins'

const KC_BASE = 'http://localhost:8080'
const ISSUER = `${KC_BASE}/realms/proxy-smart`
const PROXY_BASE = 'http://localhost:8445'
const MCP_AUD = `${PROXY_BASE}/mcp`

useSuiteEnv({
  KEYCLOAK_BASE_URL: KC_BASE,
  KEYCLOAK_PUBLIC_URL: KC_BASE,
  KEYCLOAK_REALM: 'proxy-smart',
  KEYCLOAK_ADMIN_CLIENT_ID: 'admin-service',
  KEYCLOAK_ADMIN_UI_CLIENT_ID: 'admin-ui',
  BASE_URL: PROXY_BASE,
  MCP_ENDPOINT_PATH: '/mcp',
})
mockCorsOriginsModule()

const { saveMcpEndpointConfig } = await import('../src/lib/mcp-endpoint-config')
const { mcpEndpointRoutes } = await import('../src/routes/mcp-endpoint')

await saveMcpEndpointConfig({
  enabled: true,
  disabledTools: [],
  enabledTools: null,
  exposeResourcesAsTools: true,
  prefabUi: null,
  updatedAt: new Date().toISOString(),
})

const app = new Elysia().use(mcpEndpointRoutes)

function initialize(token: string): Promise<Response> {
  return app.handle(new Request(`${PROXY_BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }),
  }))
}

const admin = { iss: ISSUER, sub: 'admin-1', realmRoles: ['admin'], clientRoles: { 'realm-management': ['realm-admin'] } }

describe('/mcp audience', () => {
  it('accepts a token whose aud is the MCP resource', async () => {
    const res = await initialize(signTestToken({ ...admin, aud: MCP_AUD, azp: 'https://claude.ai/oauth/mcp-oauth-client-metadata' }))
    expect(res.status).toBe(200)
  })

  // The shape Keycloak returns when it refreshes an offline grant (keycloak#53261).
  it.each([
    ['a widened offline refresh', ['mcp-resource-server', 'fhir-resource-server', 'realm-management', 'admin-ui', 'account']],
    ['an admin UI token', ['admin-ui', 'realm-management']],
    ['the MCP resource client alone', ['mcp-resource-server']],
    ['a SMART app token bound to the FHIR base', [`${PROXY_BASE}/proxy-smart-backend/hapi/R4`]],
  ])('refuses %s with 401 invalid_token and the resource metadata challenge', async (_label, aud) => {
    const res = await initialize(signTestToken({ ...admin, aud, azp: 'admin-ui' }))
    expect(res.status).toBe(401)
    const challenge = res.headers.get('www-authenticate') ?? ''
    expect(challenge).toContain('error="invalid_token"')
    expect(challenge).toContain(`resource_metadata="${PROXY_BASE}/.well-known/oauth-protected-resource"`)
  })
})
