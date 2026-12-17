// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** /mcp offers the admin tools to exactly the callers the admin API accepts. */

import { describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { isRecord, parseJson } from '@proxy-smart/guards'
import { useSuiteEnv } from './helpers/test-env'
import { signTestToken } from './helpers/jwt-test-keys'
import { mockCorsOriginsModule } from './helpers/cors-origins'

const KC_BASE = 'http://localhost:8080'
const PROXY_BASE = 'http://localhost:8445'
const WRITE_TOOL = 'create_admin_widgets'

useSuiteEnv({
  KEYCLOAK_BASE_URL: KC_BASE,
  KEYCLOAK_PUBLIC_URL: KC_BASE,
  KEYCLOAK_REALM: 'proxy-smart',
  KEYCLOAK_ADMIN_UI_CLIENT_ID: 'admin-ui',
  BASE_URL: PROXY_BASE,
  MCP_ENDPOINT_PATH: '/mcp',
  KEYCLOAK_ADMIN_REALM_ROLES: undefined,
  KEYCLOAK_ADMIN_CLIENT_ROLES: undefined,
})
mockCorsOriginsModule()

const { saveMcpEndpointConfig } = await import('../src/lib/mcp-endpoint-config')
const { mcpEndpointRoutes } = await import('../src/routes/mcp-endpoint')
const { initializeToolRegistry, setDispatchApp } = await import('../src/lib/ai/tool-registry')

const widgets = new Elysia({ prefix: '/admin/widgets' }).get('', () => []).post('', () => ({ created: true }))
initializeToolRegistry(widgets, { prefixes: ['/admin/'] })
setDispatchApp(widgets)

await saveMcpEndpointConfig({
  enabled: true,
  disabledTools: [],
  enabledTools: null,
  exposeResourcesAsTools: true,
  prefabUi: null,
  updatedAt: new Date().toISOString(),
})

const app = new Elysia().use(mcpEndpointRoutes)

async function offered(grants: { realmRoles?: string[]; clientRoles?: Record<string, string[]> }): Promise<string[]> {
  const token = signTestToken({ iss: `${KC_BASE}/realms/proxy-smart`, sub: 'caller', aud: `${PROXY_BASE}/mcp`, azp: 'mcp-client', ...grants })
  const res = await app.handle(new Request(`${PROXY_BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }))
  expect(res.status).toBe(200)
  const text = await res.text()
  const body = parseJson(text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? text)
  const tools: unknown[] = isRecord(body) && isRecord(body.result) && Array.isArray(body.result.tools) ? body.result.tools : []
  return tools.flatMap((tool) => (isRecord(tool) && typeof tool.name === 'string' ? [tool.name] : []))
}

describe('admin tools on /mcp', () => {
  it.each([
    ['the product admin role', { realmRoles: ['proxy-smart-admin'] }],
    ['a Keycloak management right', { clientRoles: { 'realm-management': ['manage-clients'] } }],
  ])('are offered to a caller with only %s', async (_, grants) => {
    const tools = await offered(grants)
    expect(tools).toContain(WRITE_TOOL)
    expect(tools).toContain('read_resource')
  })

  it.each([
    ['no admin role', { realmRoles: ['user'] }],
    ['an admin role of an unrelated client', { clientRoles: { 'other-app': ['admin'] } }],
  ])('are absent for a caller with %s', async (_, grants) => {
    const tools = await offered(grants)
    expect(tools).toContain('search_documentation')
    expect(tools).not.toContain(WRITE_TOOL)
    expect(tools).not.toContain('read_resource')
  })
})
