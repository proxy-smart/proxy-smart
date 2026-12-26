// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord, parseJson } from '@proxy-smart/guards'
import { TOKEN_ENDED_CLOSE_CODE } from '../../src/routes/websocket-factory'
import { adminToken, mcpResource, send, tokenRequest, tokensFrom, userToken } from './client'
import { FHIR_SERVER, PATIENT_A, PRACTITIONER, SHORT_LIVED_CLIENT, SHORT_LIVED_SECONDS, requireStack, seeded, stackEnv } from './fixtures'
import { b64url, decodePart } from './jwt'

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

/** Monitoring channels the published API does not list, and what each answer grants. */
const CHANNELS = ['/oauth/monitoring/websocket', '/consent/monitoring/websocket']
const GRANTED = ['auth_success', 'events_data', 'analytics_data', 'subscription_confirmed', 'filter_updated', 'control_result']
const ASKS = [
  { type: 'subscribe', data: { subscriptionType: 'events' } },
  { type: 'subscribe', data: { subscriptionType: 'analytics' } },
  { type: 'filter', data: { filters: { eventTypes: ['LOGIN'] } } },
  { type: 'control', data: { action: 'export_logs' } },
]

/** The type of every message a monitoring channel sends while the messages go out one by one, each after the answer to the last. */
async function channelAnswers(node: string, path: string, messages: unknown[]): Promise<string[]> {
  const ws = new WebSocket(`${node.replace(/^http/, 'ws')}${path}`)
  const types: string[] = []
  let answered = () => {}
  const answer = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${path} on ${node} sent nothing`)), 10_000)
    answered = () => {
      clearTimeout(timer)
      resolve()
    }
  })
  ws.addEventListener('message', (event) => {
    const message = parseJson(String(event.data))
    types.push(isRecord(message) ? String(message.type) : 'unreadable')
    answered()
  })
  try {
    await answer()
    for (const message of messages) {
      const next = answer()
      ws.send(JSON.stringify(message))
      await next
      await Bun.sleep(200)
    }
    return types
  } finally {
    ws.close()
  }
}

describe.skipIf(!live)('administration without the administrator role', () => {
  const env = () => requireStack(live)
  const request = (node: string, token: string, method: string, path: string, body?: unknown) => send(`${node}${path}`, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(method !== 'GET' && { 'content-type': 'application/json' }) },
    ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
  })
  const tokens = { none: '', patient: '', practitioner: '', admin: '' }

  beforeAll(async () => {
    const [n1] = env().nodes
    tokens.patient = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser', mcpResource(env()))).accessToken
    tokens.practitioner = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser', mcpResource(env()))).accessToken
    tokens.admin = await adminToken(env(), n1)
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

  it.serial('streams monitoring events to the administrator on every node (control)', async () => {
    for (const node of env().nodes) {
      for (const path of CHANNELS) {
        const types = await channelAnswers(node, path, [{ type: 'auth', token: tokens.admin }, ...ASKS.slice(0, 1)])
        for (const type of ['auth_success', 'events_data', 'subscription_confirmed']) expect(types, `${path} on ${node}`).toContain(type)
      }
    }
  })

  it.serial('streams nothing to a patient, a practitioner, a forged administrator token or nobody on the monitoring channels', async () => {
    const [header, payload, signature] = tokens.admin.split('.')
    const forged = `${header}.${b64url({ ...decodePart(tokens.admin, 1), sub: 'adversarial' })}.${signature}`
    const callers: Record<string, string | undefined> = { none: undefined, patient: tokens.patient, practitioner: tokens.practitioner, forged, unsigned: `${b64url({ alg: 'none', typ: 'JWT' })}.${payload}.` }
    for (const node of env().nodes) {
      for (const path of CHANNELS) {
        for (const [caller, token] of Object.entries(callers)) {
          const types = await channelAnswers(node, path, token === undefined ? ASKS : [{ type: 'auth', token }, ...ASKS])
          const detail = `${caller} at ${path} on ${node}: ${types.join(', ')}`
          expect(types.filter((type) => GRANTED.includes(type)), detail).toEqual([])
          if (token !== undefined) expect(types, detail).toContain('auth_error')
        }
      }
    }
  })

  it.serial('closes a monitoring channel, on either node, once the administrator token it was opened with expires', async () => {
    const admin = seeded({ username: 'admin' })
    for (const node of env().nodes) {
      const short = tokensFrom(await tokenRequest(node, {
        grant_type: 'password', client_id: SHORT_LIVED_CLIENT, username: admin.username, password: admin.password, scope: 'openid', resource: mcpResource(env()),
      })).accessToken
      const ws = new WebSocket(`${node.replace(/^http/, 'ws')}${CHANNELS[1]}`)
      const closed = new Promise<number>((resolve) => ws.addEventListener('close', (event) => resolve(event.code)))
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: short })))
      const code = await Promise.race([closed, Bun.sleep((SHORT_LIVED_SECONDS + 10) * 1000).then(() => 0)])
      ws.close()
      expect(code, node).toBe(TOKEN_ENDED_CLOSE_CODE)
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
