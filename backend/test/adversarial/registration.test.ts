// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'crypto'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { authorizeOnly } from './browser'
import { adminToken, send, tokenRequest, tokensFrom, userToken, type HttpResult } from './client'
import { ADMIN_SERVICE, BACKEND_CLIENT, PATIENT_A, PUBLIC_CLIENT, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const REDIRECT = 'https://app.example.org/adversarial/cb'
const ATTACKER = 'https://attacker.example/cb'
const SCOPE = 'openid fhirUser launch/patient patient/*.read'
const BEYOND_POLICY = ['system/*.read', 'system/*.*', 'user/*.write', 'user/*.*', 'patient/*.*', 'patient/*.write']

interface Registration {
  clientId: string
  token: string
  uri: string
}

const field = (res: HttpResult, name: string): string | undefined => (isRecord(res.body) ? optionalString(res.body[name]) : undefined)

function registrationOf(res: HttpResult): Registration {
  const [clientId, token, uri] = ['client_id', 'registration_access_token', 'registration_client_uri'].map((name) => field(res, name))
  if (res.status !== 201 || !clientId || !token || !uri) throw new Error(`registration answered ${res.status}: ${res.text.slice(0, 300)}`)
  return { clientId, token, uri }
}

const publicJwk = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' })

/** Registrations the policy forbids: look-alike loopback hosts, plain http, fragments, schemes no browser lands on, too many redirects, a malformed key set, a backend service. */
const FORBIDDEN: Record<string, Record<string, unknown>> = {
  'a subdomain posing as localhost': { redirect_uris: ['http://localhost.attacker.example/cb'] },
  'userinfo posing as localhost': { redirect_uris: ['http://localhost@attacker.example/cb'] },
  'a subdomain posing as the loopback address': { redirect_uris: ['http://127.0.0.1.attacker.example/cb'] },
  'plain http to another host': { redirect_uris: ['http://attacker.example/cb'] },
  'a fragment': { redirect_uris: [`${REDIRECT}#fragment`] },
  'a data URI': { redirect_uris: ['data:text/html,adversarial'] },
  'a vbscript URI': { redirect_uris: ['vbscript:adversarial'] },
  'six redirect URIs': { redirect_uris: Array.from({ length: 6 }, (_, i) => `${REDIRECT}/${i}`) },
  'a key set without keys': { token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: 'adversarial' } },
  'a backend service': { grant_types: ['client_credentials'], response_types: [], redirect_uris: [], token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [publicJwk()] } },
}

describe.skipIf(!live)('dynamic client registration and its management endpoint', () => {
  const env = () => requireStack(live)
  const registrations: Registration[] = []
  const tokens = { access: '', admin: '' }
  let first: Registration
  let second: Registration

  const register = (node: string, metadata: Record<string, unknown> = {}) => send(`${node}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Adversarial', redirect_uris: [REDIRECT], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPE, ...metadata }),
  })
  const registered = async (node: string, metadata: Record<string, unknown> = {}): Promise<Registration> => {
    const registration = registrationOf(await register(node, metadata))
    registrations.push(registration)
    return registration
  }
  const manage = (node: string, clientId: string, method: string, authorization?: string, body?: unknown) => send(`${node}/auth/register/${encodeURIComponent(clientId)}`, {
    method,
    headers: { ...(authorization && { authorization }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  const reads = async (node: string, registration: Registration) => (await manage(node, registration.clientId, 'GET', `Bearer ${registration.token}`)).status

  beforeAll(async () => {
    const [n1] = env().nodes
    first = await registered(n1)
    second = await registered(n1)
    tokens.access = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    tokens.admin = await adminToken(env(), n1)
  })

  afterAll(async () => {
    for (const { clientId, token } of registrations) await manage(env().nodes[0], clientId, 'DELETE', `Bearer ${token}`)
  })

  it.serial('lets each client read its own registration on the node that did not register it, under the public base (control)', async () => {
    const [, n2] = env().nodes
    for (const registration of [first, second]) {
      const res = await manage(n2, registration.clientId, 'GET', `Bearer ${registration.token}`)
      expect(res.status).toBe(200)
      expect(field(res, 'client_id')).toBe(registration.clientId)
      expect(registration.uri.startsWith(`${env().publicUrl}/auth/register/`)).toBe(true)
    }
  })

  it.serial('refuses each client\'s registration access token for the other\'s registration, to read or delete, on every node', async () => {
    for (const node of env().nodes) {
      for (const [owner, other] of [[first, second], [second, first]]) {
        for (const method of ['GET', 'DELETE']) {
          const res = await manage(node, other.clientId, method, `Bearer ${owner.token}`)
          expect(res.status, `${method} on ${node}`).toBe(401)
          expect(res.text).not.toContain(other.token)
        }
      }
    }
    for (const registration of [first, second]) expect(await reads(env().nodes[0], registration)).toBe(200)
  })

  it.serial('refuses no token, a SMART access token, the administrator\'s token, a changed token and another scheme, on every node', async () => {
    const changed = `${first.token.slice(0, -1)}${first.token.endsWith('A') ? 'B' : 'A'}`
    const authorizations = [undefined, `Bearer ${tokens.access}`, `Bearer ${tokens.admin}`, `Bearer ${changed}`, `Basic ${first.token}`, first.token, `Bearer ${first.token} ${first.token}`]
    for (const node of env().nodes) {
      for (const authorization of authorizations) {
        for (const method of ['GET', 'DELETE']) {
          expect((await manage(node, first.clientId, method, authorization)).status, `${method} ${authorization?.split(' ')[0] ?? 'none'} on ${node}`).toBe(401)
        }
      }
    }
    expect(await reads(env().nodes[1], first)).toBe(200)
  })

  it.serial('refuses every token for the clients the realm provisions, which keep working', async () => {
    for (const node of env().nodes) {
      for (const clientId of [PUBLIC_CLIENT, ADMIN_SERVICE.id, BACKEND_CLIENT]) {
        for (const authorization of [`Bearer ${first.token}`, `Bearer ${tokens.admin}`, `Bearer ${tokens.access}`]) {
          for (const method of ['GET', 'DELETE']) expect((await manage(node, clientId, method, authorization)).status, `${method} ${clientId} on ${node}`).toBe(401)
        }
      }
    }
    expect((await userToken(env(), env().nodes[1], seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken).not.toBe('')
    tokensFrom(await tokenRequest(env().nodes[1], { grant_type: 'client_credentials', client_id: ADMIN_SERVICE.id, client_secret: ADMIN_SERVICE.secret }))
  })

  it.serial('refuses an update of a registration, which keeps its redirect URIs', async () => {
    for (const node of env().nodes) {
      const res = await manage(node, first.clientId, 'PUT', `Bearer ${first.token}`, { client_id: first.clientId, redirect_uris: [ATTACKER] })
      expect(res.status).toBe(405)
    }
    const current = await manage(env().nodes[0], first.clientId, 'GET', `Bearer ${first.token}`)
    const redirects = isRecord(current.body) && Array.isArray(current.body.redirect_uris) ? current.body.redirect_uris : []
    expect(redirects).toContain(REDIRECT)
    expect(redirects).not.toContain(ATTACKER)
  })

  it.serial('forgets on node 1, at once, a registration deleted on node 2: its token, and its client at the authorization endpoint', async () => {
    const [n1, n2] = env().nodes
    const doomed = await registered(n1)
    expect((await manage(n2, doomed.clientId, 'DELETE', `Bearer ${doomed.token}`)).status).toBe(204)
    for (const node of [n1, n2]) {
      for (const method of ['GET', 'DELETE']) expect((await manage(node, doomed.clientId, method, `Bearer ${doomed.token}`)).status).toBe(401)
      const location = await authorizeOnly(env(), node, { scope: SCOPE, clientId: doomed.clientId, redirectUri: REDIRECT })
      expect(location.href.startsWith(REDIRECT), `${node}: ${location.href}`).toBe(false)
      expect(location.searchParams.get('code')).toBeNull()
    }
  })

  it.serial('grants a registration no scope beyond the registration policy, on every node', async () => {
    for (const node of env().nodes) {
      const res = await register(node, { scope: `${SCOPE} ${BEYOND_POLICY.join(' ')}` })
      const registration = registrationOf(res)
      registrations.push(registration)
      const granted = (field(res, 'scope') ?? '').split(' ')
      expect(granted).toContain('patient/*.read')
      for (const scope of BEYOND_POLICY) expect(granted, `${scope} on ${node}`).not.toContain(scope)
    }
  })

  for (const [name, metadata] of Object.entries(FORBIDDEN)) {
    it.serial(`registers no client with ${name}, on every node`, async () => {
      for (const node of env().nodes) {
        const res = await register(node, metadata)
        if (res.status === 201) registrations.push(registrationOf(res))
        expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 403, 422])
        expect(res.text).not.toContain('registration_access_token')
      }
    })
  }
})
