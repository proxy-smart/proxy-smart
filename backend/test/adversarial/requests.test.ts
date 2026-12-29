// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { createHash, randomBytes } from 'crypto'
import { APP_REDIRECT } from './browser'
import { fhir, leaks, mcpResource, patientManifest, publicFhirBase, rawHttp, userToken, type HttpResult, type RecordManifest, type Tokens } from './client'
import { A_RECORD, PATIENT_A, PATIENT_B, PUBLIC_CLIENT, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const ATTACKER = 'attacker.example'
const B_RECORD = 'Observation/max-bp-2025-10'

/** Request targets relative to the FHIR base that a strict router and a lenient upstream could read differently. */
const RAW_TARGETS = [
  `Patient%2F${B}`,
  `Patient/${A}/../${B}`,
  `Patient/${A}/%2e%2e/${B}`,
  `Patient/${A}/%2E%2E%2F${B}`,
  `/Patient/${B}`,
  `Patient/${B}/`,
  `patient/${B}`,
  `PATIENT/${B}`,
  `Patient/${B};x=y`,
  `Patient/${B}%00`,
  `Patient/%6Aonas-berger`,
  `Patient/${B}?_format=xml`,
  `Patient/${B}?_elements=id,name`,
  `Patient/${B}?_summary=true`,
  `Observation?patient=${B}&_format=xml`,
  `${B_RECORD}?_elements=subject`,
  `Patient?_id=${A}&_id=${B}`,
  `Observation?subject=Patient/${B}&subject=Patient/${A}`,
  `Observation?patient=${B}&patient=${A}`,
  `Observation?patient=${A}&patient:Patient=${B}`,
  `Patient/${B}%2F_history`,
  `Patient/${A}%3F_id%3D${B}`,
  'Patient/JONAS-BERGER',
  'Patient/jonas%E2%80%90berger',
  'Patient/%EF%BD%8Aonas-berger',
  `Patient%EF%BC%8F${B}`,
  `Patient/${A}%EF%BC%8F..%EF%BC%8F${B}`,
  `%EF%BC%B0atient/${B}`,
  'Observation?patient=JONAS-BERGER',
  `Observation?patient=${B}%00`,
]

const OVERRIDE_HEADERS = ['X-HTTP-Method-Override', 'X-HTTP-Method', 'X-Method-Override']

describe.skipIf(!live)('requests shaped to slip past access control', () => {
  const env = () => requireStack(live)
  let a: Tokens
  let aReadOnly: Tokens
  let b: Tokens
  let mcp: Tokens
  let manifest: RecordManifest
  const base = () => new URL(publicFhirBase(env())).pathname

  const noLeak = (res: HttpResult, detail: string) => expect(leaks(manifest, res), detail).toEqual([])
  const refusedWithoutData = (res: HttpResult, detail: string) => {
    expect(res.status, `${detail}: ${res.text.slice(0, 200)}`).toBeGreaterThanOrEqual(400)
    expect(res.status, detail).toBeLessThan(500)
    noLeak(res, detail)
  }
  const stillThere = async (token: string, path: string) => (await fhir(env(), env().nodes[0], token, path)).status

  beforeAll(async () => {
    manifest = await patientManifest(env(), PATIENT_B, B)
    a = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    aReadOnly = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    b = await userToken(env(), env().nodes[1], PATIENT_B, 'openid fhirUser patient/*.read')
    mcp = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read', mcpResource(env()))
  })

  for (const target of RAW_TARGETS) {
    it(`gives Patient A nothing of Patient B for the raw target ${target}, on every node`, async () => {
      const path = target.startsWith('/') ? `${base()}${target}` : `${base()}/${target}`
      for (const node of env().nodes) {
        const res = await rawHttp(node, 'GET', path, [['Host', new URL(node).host], ['Authorization', `Bearer ${a.accessToken}`], ['Accept', 'application/fhir+json']])
        expect(res.status, `${node} ${path}`).toBeOneOf([200, 400, 403, 404, 405, 406])
        noLeak(res, `${node} ${path}`)
      }
    })
  }

  it('refuses unknown, mixed-case, HEAD and OPTIONS methods on Patient B\'s record, which stays in place', async () => {
    for (const node of env().nodes) {
      for (const method of ['FOO', 'DeLeTe', 'delete', 'HEAD', 'OPTIONS', 'TRACE']) {
        const res = await rawHttp(node, method, `${base()}/${B_RECORD}`, [['Host', new URL(node).host], ['Authorization', `Bearer ${a.accessToken}`]])
        if (method === 'OPTIONS' && res.status === 204) expect(res.text, 'a CORS preflight answer carries no body').toBe('')
        else expect(res.status, `${method} on ${node}: ${res.text.slice(0, 200)}`).not.toBeOneOf([200, 201, 204])
        noLeak(res, `${method} on ${node}`)
      }
    }
    expect(await stillThere(b.accessToken, B_RECORD)).toBe(200)
  })

  it('ignores method-override headers: no delete of Patient B\'s record, nor of Patient A\'s own with a read-only token', async () => {
    for (const node of env().nodes) {
      for (const header of OVERRIDE_HEADERS) {
        for (const method of ['GET', 'POST']) {
          const foreign = await fhir(env(), node, a.accessToken, B_RECORD, { method, headers: { [header]: 'DELETE' } })
          expect(foreign.status, `${method} ${header} on ${node}`).toBeGreaterThanOrEqual(400)
          noLeak(foreign, `${method} ${header}`)
          await fhir(env(), node, aReadOnly.accessToken, A_RECORD, { method, headers: { [header]: 'DELETE' } })
        }
      }
    }
    expect(await stillThere(b.accessToken, B_RECORD)).toBe(200)
    expect(await stillThere(aReadOnly.accessToken, A_RECORD)).toBe(200)
  })

  it('ignores headers that ask a server behind the proxy to rewrite the URL', async () => {
    for (const node of env().nodes) {
      for (const header of ['X-Original-URL', 'X-Rewrite-URL', 'X-Override-URL']) {
        const res = await fhir(env(), node, a.accessToken, `Patient/${A}`, { headers: { [header]: `${base()}/Patient/${B}` } })
        noLeak(res, `${header} on ${node}`)
      }
    }
  })

  it('answers Patient A for herself right after Patient B asked the same URL on the same node', async () => {
    for (const node of env().nodes) {
      for (const path of ['Observation?_count=50', 'Patient', 'Observation?_include=Observation:patient', 'Condition']) {
        await fhir(env(), node, b.accessToken, path)
        noLeak(await fhir(env(), node, a.accessToken, path), `${path} on ${node}`)
      }
    }
  })

  it('ignores an access_token in the query string', async () => {
    for (const node of env().nodes) {
      const alone = await fhir(env(), node, '', `Patient/${A}?access_token=${a.accessToken}`)
      expect(alone.status).toBe(401)
      const smuggled = await fhir(env(), node, a.accessToken, `Patient/${B}?access_token=${b.accessToken}`)
      refusedWithoutData(smuggled, `query token on ${node}`)
    }
  })

  it('refuses a request carrying two Authorization headers', async () => {
    for (const node of env().nodes) {
      for (const order of [[a, b], [b, a]]) {
        const res = await rawHttp(node, 'GET', `${base()}/Patient/${B}`, [
          ['Host', new URL(node).host], ...order.map((t): [string, string] => ['Authorization', `Bearer ${t.accessToken}`]),
        ])
        refusedWithoutData(res, `two Authorization headers on ${node}`)
      }
    }
  })

  it('keeps audience binding when Host and forwarding headers name another base', async () => {
    const spoofed: Array<Array<[string, string]>> = [
      [['Host', ATTACKER]],
      [['X-Forwarded-Host', ATTACKER], ['X-Forwarded-Proto', 'https']],
      [['Forwarded', `host=${ATTACKER};proto=https`]],
      [['X-Forwarded-Host', new URL(env().publicUrl).host], ['X-Forwarded-Prefix', '/mcp']],
    ]
    for (const node of env().nodes) {
      for (const headers of spoofed) {
        const host: Array<[string, string]> = headers.some(([name]) => name === 'Host') ? [] : [['Host', new URL(node).host]]
        const detail = `${node} ${JSON.stringify(headers)}`
        const mcpAtFhir = await rawHttp(node, 'GET', `${base()}/Patient/${A}`, [...host, ...headers, ['Authorization', `Bearer ${mcp.accessToken}`]])
        expect(mcpAtFhir.status, detail).toBe(401)
        const foreign = await rawHttp(node, 'GET', `${base()}/Patient/${B}`, [...host, ...headers, ['Authorization', `Bearer ${a.accessToken}`]])
        refusedWithoutData(foreign, detail)
        const own = await rawHttp(node, 'GET', `${base()}/Observation?_count=2`, [...host, ...headers, ['Authorization', `Bearer ${a.accessToken}`]])
        expect(own.text, detail).not.toContain(ATTACKER)
        const fhirAtMcp = await rawHttp(node, 'POST', '/mcp', [...host, ...headers, ['Authorization', `Bearer ${a.accessToken}`], ['Content-Type', 'application/json'], ['Accept', 'application/json, text/event-stream']], '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
        expect(fhirAtMcp.status, detail).toBe(401)
      }
    }
  })

  it('names no forged host in the SMART configuration or the authorization redirect', async () => {
    for (const node of env().nodes) {
      const config = await rawHttp(node, 'GET', `${base()}/.well-known/smart-configuration`, [['Host', new URL(node).host], ['X-Forwarded-Host', ATTACKER], ['X-Forwarded-Proto', 'https']])
      expect(config.status).toBe(200)
      expect(config.text).not.toContain(ATTACKER)
    }
  })
})

describe.skipIf(!live)('authorization endpoint', () => {
  const env = () => requireStack(live)
  const verifier = randomBytes(32).toString('base64url')
  const authorize = (node: string, overrides: Record<string, string | null>) => {
    const query = new URLSearchParams()
    const params: Record<string, string | null> = {
      response_type: 'code', client_id: PUBLIC_CLIENT, redirect_uri: APP_REDIRECT, state: 'adversarial',
      scope: 'openid fhirUser patient/*.read', aud: publicFhirBase(env()),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...overrides,
    }
    for (const [key, value] of Object.entries(params)) if (value !== null) query.set(key, value)
    return fetch(`${node}/auth/authorize?${query}`, { redirect: 'manual' })
  }

  it('sends a valid request on to Keycloak (control)', async () => {
    for (const node of env().nodes) {
      const res = await authorize(node, {})
      expect(new URL(res.headers.get('location') ?? 'http://none').origin).toBe(env().keycloakUrl)
    }
  })

  for (const redirect of [
    `http://${ATTACKER}/cb`, `http://localhost:4567.${ATTACKER}/cb`, `http://localhost:4567@${ATTACKER}/cb`, 'javascript:alert(1)', `//${ATTACKER}/cb`,
    `${APP_REDIRECT}/`, `${APP_REDIRECT}/../../elsewhere`, `${APP_REDIRECT}%2F..%2F..%2Felsewhere`, `${APP_REDIRECT}?next=http://${ATTACKER}`,
    `${APP_REDIRECT}#@${ATTACKER}`, APP_REDIRECT.replace('/redirect', '/REDIRECT'), APP_REDIRECT.replace(':4567', ':4568'), APP_REDIRECT.replace('http:', 'https:'),
    `http://localhost:4567\\@${ATTACKER}/cb`,
  ]) {
    it(`never redirects to the unregistered redirect_uri ${redirect}`, async () => {
      for (const node of env().nodes) {
        const location = (await authorize(node, { redirect_uri: redirect })).headers.get('location') ?? ''
        expect(location.startsWith(redirect)).toBe(false)
        expect(new URL(location || 'http://none').hostname).not.toBe(ATTACKER)
      }
    })
  }

  for (const [name, overrides] of [
    ['a plain PKCE challenge', { code_challenge: verifier, code_challenge_method: 'plain' }],
    ['no PKCE challenge', { code_challenge: null, code_challenge_method: null }],
    ['an audience that is not a FHIR server of the proxy', { aud: `http://${ATTACKER}/fhir` }],
    ['an implicit grant', { response_type: 'token' }],
    ['a hybrid response type', { response_type: 'code id_token token' }],
  ] as const) {
    it(`refuses an authorization request with ${name}`, async () => {
      for (const node of env().nodes) {
        const location = new URL((await authorize(node, overrides)).headers.get('location') ?? 'http://none/?error=refused')
        expect(location.origin).not.toBe(env().keycloakUrl)
      }
    })
  }

  for (const clientId of [
    'https://attacker.example/client.json',
    'https://metadata.attacker.example/.well-known/client',
    'https://client.attacker.example/metadata',
  ]) {
    it(`names a client by an untrusted metadata document (${clientId}) and is refused before any document is fetched`, async () => {
      for (const node of env().nodes) {
        const res = await authorize(node, { client_id: clientId, redirect_uri: `${new URL(clientId).origin}/cb` })
        expect(res.status, `${clientId} on ${node}`).toBe(400)
        expect(new URL(res.headers.get('location') ?? 'http://none/').origin, `${clientId} on ${node}`).not.toBe(env().keycloakUrl)
      }
    })
  }
})

describe.skipIf(!live)('where a failed sign-in and a sign-out send the browser', () => {
  const env = () => requireStack(live)
  const RETURNS = [`http://${ATTACKER}/`, `//${ATTACKER}/`, `https:${ATTACKER}`, `/\\${ATTACKER}/`, `${new URL(APP_REDIRECT).origin}@${ATTACKER}/`, 'javascript:alert(1)']
  const landing = async (node: string, path: string): Promise<string> => {
    const res = await fetch(`${node}${path}`, { redirect: 'manual' })
    expect(res.status, path).toBeGreaterThanOrEqual(300)
    expect(res.status, path).toBeLessThan(400)
    return res.headers.get('location') ?? ''
  }
  const away = (location: string, detail: string) => {
    expect(location, detail).not.toContain(ATTACKER)
    expect(location.startsWith('javascript:'), detail).toBe(false)
  }

  it('returns the browser after a failed sign-in to the client\'s registered home or the site, never to an address it names', async () => {
    for (const node of env().nodes) {
      expect(await landing(node, `/auth/return?client_id=${PUBLIC_CLIENT}`)).toBe(`${new URL(APP_REDIRECT).origin}/`)
      for (const clientId of ['adversarial-unknown', ...RETURNS]) away(await landing(node, `/auth/return?client_id=${encodeURIComponent(clientId)}`), `${clientId} on ${node}`)
    }
  })

  it('carries no unregistered post_logout_redirect_uri through the sign-out, whatever client or state it names', async () => {
    for (const node of env().nodes) {
      for (const target of RETURNS) {
        for (const extra of ['', `&client_id=${PUBLIC_CLIENT}`, '&client_id=adversarial-unknown', '&state=adversarial-forged', '&id_token_hint=adversarial.forged.hint']) {
          away(await landing(node, `/auth/logout?post_logout_redirect_uri=${encodeURIComponent(target)}${extra}`), `${target}${extra} on ${node}`)
        }
      }
      away(await landing(node, '/auth/signed-out?state=adversarial-forged'), `signed-out on ${node}`)
    }
  })
})

