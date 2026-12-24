// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { send, userToken } from './client'
import { FHIR_SERVER, PATIENT_A, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const METHODS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete'])
const PLACEHOLDER = 'adversarial'

async function adminRoutes(node: string): Promise<Array<{ method: string; path: string }>> {
  const spec: unknown = await (await fetch(`${node}/swagger/json`)).json()
  const paths = isRecord(spec) && isRecord(spec.paths) ? spec.paths : {}
  return Object.entries(paths).flatMap(([path, item]) => (path.startsWith('/admin') && isRecord(item)
    ? Object.keys(item).filter((method) => METHODS.has(method)).map((method) => ({ method: method.toUpperCase(), path: path.replace(/\{[^}]+\}/g, PLACEHOLDER) }))
    : []))
}

describe.skipIf(!live)('administration without the administrator role', () => {
  const env = () => requireStack(live)
  const mcpResource = () => `${env().publicUrl}/mcp`
  const request = (node: string, token: string, method: string, path: string, body?: unknown) => send(`${node}${path}`, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(method !== 'GET' && { 'content-type': 'application/json' }) },
    ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
  })
  const tokens = { none: '', patient: '', practitioner: '', admin: '' }

  beforeAll(async () => {
    const [n1] = env().nodes
    tokens.patient = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser', mcpResource())).accessToken
    tokens.practitioner = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser', mcpResource())).accessToken
    tokens.admin = (await userToken(env(), n1, seeded({ username: 'admin' }), 'openid', mcpResource())).accessToken
  })

  it.serial('serves the administrator on every node (control)', async () => {
    for (const node of env().nodes) expect((await request(node, tokens.admin, 'GET', '/admin/fhir-servers')).status).toBe(200)
  })

  it.serial('refuses every published administration route to a patient, a practitioner and nobody', async () => {
    const routes = await adminRoutes(env().nodes[0])
    expect(routes.length).toBeGreaterThan(100)
    const answered: string[] = []
    for (const { method, path } of routes) {
      const [node] = env().nodes
      for (const caller of ['none', 'patient', 'practitioner'] as const) {
        const { status } = await request(node, tokens[caller], method, path)
        if (status !== (caller === 'none' ? 401 : 403)) answered.push(`${caller} ${method} ${path}: ${status}`)
      }
    }
    expect(answered).toEqual([])
  })

  it.serial('leaves a FHIR server as it was when a user without the role changes how the proxy reaches it', async () => {
    const path = `/admin/fhir-servers/${FHIR_SERVER}`
    const before = (await request(env().nodes[0], tokens.admin, 'GET', path)).body
    for (const node of env().nodes) {
      for (const caller of ['none', 'patient', 'practitioner'] as const) {
        for (const [method, route, body] of [
          ['PATCH', `${path}/settings`, { upstreamAuth: null }], ['PATCH', `${path}/settings`, { strictCapabilities: true }],
          ['PUT', path, { url: 'https://elsewhere.example.org/fhir', name: 'elsewhere' }], ['POST', '/admin/fhir-servers', { url: 'http://169.254.169.254/fhir', name: 'metadata' }],
          ['DELETE', path, undefined],
        ] as const) {
          expect((await request(node, tokens[caller], method, route, body)).status, `${caller} ${method} ${route}`).toBe(caller === 'none' ? 401 : 403)
        }
      }
      expect((await request(node, tokens.admin, 'GET', path)).body).toEqual(before)
    }
  })

  it.serial('registers no client whose key set or redirect points inside the network, or uses a script', async () => {
    const base = { client_name: 'Adversarial', grant_types: ['authorization_code'], response_types: ['code'], redirect_uris: ['https://app.example.org/cb'] }
    for (const [detail, extra] of Object.entries({
      metadata: { jwks_uri: 'http://169.254.169.254/latest/meta-data', token_endpoint_auth_method: 'private_key_jwt' },
      private: { jwks_uri: 'https://10.0.0.1/jwks.json', token_endpoint_auth_method: 'private_key_jwt' },
      file: { jwks_uri: 'file:///etc/passwd', token_endpoint_auth_method: 'private_key_jwt' },
      script: { redirect_uris: ['javascript:alert(1)'], token_endpoint_auth_method: 'none' },
      wildcard: { redirect_uris: ['https://*'], token_endpoint_auth_method: 'none' },
    })) {
      for (const node of env().nodes) {
        const res = await request(node, '', 'POST', '/auth/register', { ...base, ...extra })
        expect(res.status, `${detail} on ${node}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 403])
        expect(res.text).not.toContain('registration_access_token')
      }
    }
  })
})
