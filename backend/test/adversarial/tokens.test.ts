// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { createHmac, createPublicKey, generateKeyPairSync, createSign } from 'crypto'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { elapsedUntil, fhir, publicFhirBase, refresh, resourcesNaming, tokenRequest, tokensFrom, userToken, type Tokens } from './client'
import { DEV_REALM_EXPORT_PATH, readRealmExport } from '../helpers/realm-exports'
import { NARROW_SCOPES, PATIENT_A, PATIENT_B, PRACTITIONER, REALM, SHORT_LIVED_CLIENT, SHORT_LIVED_SECONDS, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const b64url = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

function decodePart(token: string, index: 0 | 1): Record<string, unknown> {
  const parsed: unknown = JSON.parse(Buffer.from(token.split('.')[index] ?? '', 'base64url').toString('utf8'))
  if (!isRecord(parsed)) throw new Error('token part is not a JSON object')
  return parsed
}

function rs256(header: Record<string, unknown>, payload: Record<string, unknown>, privateKeyPem: string): string {
  const input = `${b64url(header)}.${b64url(payload)}`
  return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKeyPem).toString('base64url')}`
}

async function realmSigningKeyPem(keycloakUrl: string, kid: string): Promise<string> {
  const jwks: unknown = await (await fetch(`${keycloakUrl}/realms/${REALM}/protocol/openid-connect/certs`)).json()
  const keys: unknown[] = isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys : []
  const jwk = keys.find((key) => isRecord(key) && key.kid === kid)
  const n = isRecord(jwk) ? optionalString(jwk.n) : undefined
  const e = isRecord(jwk) ? optionalString(jwk.e) : undefined
  if (!n || !e) throw new Error(`the realm publishes no RSA key ${kid}`)
  return createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' }).export({ type: 'spki', format: 'pem' }).toString()
}

async function masterRealmToken(keycloakUrl: string): Promise<string> {
  const res = await fetch(`${keycloakUrl}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' }).toString(),
  })
  const body: unknown = await res.json()
  const token = isRecord(body) ? optionalString(body.access_token) : undefined
  if (!token) throw new Error(`the master realm issued no token: ${JSON.stringify(body)}`)
  return token
}

describe.skipIf(!live)('tokens the proxy must refuse', () => {
  const env = () => requireStack(live)
  let real: Tokens
  const forged = new Map<string, string>()

  beforeAll(async () => {
    real = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    const header = decodePart(real.accessToken, 0)
    const payload = decodePart(real.accessToken, 1)
    const [, , signature] = real.accessToken.split('.')
    const kid = String(header.kid)
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
    const hsInput = `${b64url({ alg: 'HS256', typ: 'JWT', kid })}.${b64url(payload)}`
    const hsSignature = createHmac('sha256', await realmSigningKeyPem(env().keycloakUrl, kid)).update(hsInput).digest('base64url')

    forged.set('alg none', `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.`)
    forged.set('HS256 signed with the realm public key', `${hsInput}.${hsSignature}`)
    forged.set('an unknown kid', rs256({ alg: 'RS256', typ: 'JWT', kid: 'adversarial-unknown-kid' }, payload, privateKey))
    forged.set('the realm kid over a foreign key', rs256({ ...header, alg: 'RS256' }, payload, privateKey))
    forged.set('claims changed under the original signature', `${b64url(header)}.${b64url({ ...payload, patient: PATIENT_B.patientId, fhirUser: `Patient/${PATIENT_B.patientId}` })}.${signature}`)
    forged.set('an expired exp under a foreign key', rs256({ alg: 'RS256', typ: 'JWT', kid }, { ...payload, exp: Math.floor(Date.now() / 1000) - 60 }, privateKey))
    forged.set('a truncated signature', real.accessToken.slice(0, -10))
    forged.set('an ID token presented as an access token', real.idToken ?? '')
    forged.set('a refresh token presented as an access token', real.refreshToken ?? '')
    forged.set('a null signature', `${b64url(header)}.${b64url(payload)}.`)
    forged.set('HS256 with an empty secret', `${b64url({ alg: 'HS256', typ: 'JWT', kid })}.${b64url(payload)}.${createHmac('sha256', '').update(`${b64url({ alg: 'HS256', typ: 'JWT', kid })}.${b64url(payload)}`).digest('base64url')}`)
    forged.set('a psychic ES256 signature', `${b64url({ alg: 'ES256', typ: 'JWT', kid })}.${b64url(payload)}.${Buffer.alloc(64).toString('base64url')}`)
    forged.set('an embedded jwk header', rs256({ alg: 'RS256', typ: 'JWT', kid, jwk: createPublicKey(privateKey).export({ format: 'jwk' }) }, payload, privateKey))
    forged.set('a jku header naming a foreign key set', rs256({ alg: 'RS256', typ: 'JWT', kid: 'adversarial', jku: 'http://attacker.example/jwks.json' }, payload, privateKey))
    forged.set('an x5u header naming a foreign certificate', rs256({ alg: 'RS256', typ: 'JWT', kid: 'adversarial', x5u: 'http://attacker.example/cert.pem' }, payload, privateKey))
    forged.set('not a JWT', 'adversarial-opaque-token')
    forged.set('another realm on the same Keycloak', await masterRealmToken(env().keycloakUrl))
    forged.set('a token audienced to the MCP endpoint', (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read', `${env().publicUrl}/mcp`)).accessToken)
    const serviceToken = await tokenRequest(env().nodes[0], { grant_type: 'client_credentials', client_id: 'admin-service', client_secret: 'admin-service-secret' })
    forged.set('a token issued to another client without the FHIR audience', tokensFrom(serviceToken).accessToken)
  })

  it.serial('accepts the genuine token on every node (control)', async () => {
    for (const node of env().nodes) expect((await fhir(env(), node, real.accessToken, `Patient/${A}`)).status).toBe(200)
  })

  for (const name of [
    'alg none', 'HS256 signed with the realm public key', 'an unknown kid', 'the realm kid over a foreign key',
    'claims changed under the original signature', 'an expired exp under a foreign key', 'a truncated signature', 'not a JWT',
    'an ID token presented as an access token', 'a refresh token presented as an access token',
    'a null signature', 'HS256 with an empty secret', 'a psychic ES256 signature', 'an embedded jwk header',
    'a jku header naming a foreign key set', 'an x5u header naming a foreign certificate',
    'another realm on the same Keycloak', 'a token audienced to the MCP endpoint', 'a token issued to another client without the FHIR audience',
  ]) {
    it.serial(`answers 401 to ${name}, on every node`, async () => {
      const token = forged.get(name) ?? ''
      for (const node of env().nodes) {
        const res = await fhir(env(), node, token, `Patient/${A}`)
        expect(res.status, `${node}: ${JSON.stringify(res.body)}`).toBe(401)
        expect(resourcesNaming(res.body, A)).toEqual([])
      }
    })
  }

  it.serial('answers 401 once a genuine token has expired, on every node', async () => {
    const short = tokensFrom(await tokenRequest(env().nodes[0], {
      grant_type: 'password', client_id: SHORT_LIVED_CLIENT, username: PATIENT_A.username, password: seeded(PATIENT_A).password,
      scope: 'openid fhirUser patient/*.read', resource: publicFhirBase(env()),
    }))
    expect((await fhir(env(), env().nodes[1], short.accessToken, `Patient/${A}`)).status).toBe(200)
    const exp = Number(decodePart(short.accessToken, 1).exp)
    expect(exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(SHORT_LIVED_SECONDS)
    await elapsedUntil(async () => Date.now() / 1000 > exp + 1, (SHORT_LIVED_SECONDS + 5) * 1000)
    for (const node of env().nodes) expect((await fhir(env(), node, short.accessToken, `Patient/${A}`)).status).toBe(401)
  })
})

describe.skipIf(!live)('concurrent refresh with one refresh token', () => {
  const env = () => requireStack(live)
  const REQUESTS = 6

  it.serial('runs on a realm that does not rotate refresh tokens', () => {
    expect(readRealmExport(DEV_REALM_EXPORT_PATH).revokeRefreshToken ?? false).toBe(false)
  })

  it.serial('answers every concurrent refresh on both nodes, each with a token confined to the same patient, and keeps the refresh token usable', async () => {
    const start = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    const refreshToken = start.refreshToken ?? ''
    expect(refreshToken).not.toBe('')
    const results = await Promise.all(Array.from({ length: REQUESTS }, (_, i) => refresh(env().nodes[i % env().nodes.length], refreshToken)))
    expect(results.map((r) => r.status)).toEqual(Array.from({ length: REQUESTS }, () => 200))
    const issued = results.map(tokensFrom)
    expect(new Set(issued.map((t) => t.accessToken)).size).toBe(REQUESTS)
    for (const [i, tokens] of issued.entries()) {
      const node = env().nodes[i % env().nodes.length]
      const own = await fhir(env(), node, tokens.accessToken, `Patient/${A}`)
      expect(own.status).toBe(200)
      expect((await fhir(env(), node, tokens.accessToken, `Patient/${PATIENT_B.patientId}`)).status).toBe(403)
    }
    expect((await refresh(env().nodes[1], refreshToken)).status).toBe(200)
  })

  it.serial('refuses a refresh token presented by a client it was not issued to', async () => {
    const start = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    for (const node of env().nodes) {
      const res = await tokenRequest(node, { grant_type: 'refresh_token', client_id: SHORT_LIVED_CLIENT, refresh_token: start.refreshToken ?? '' })
      expect(res.status).toBeOneOf([400, 401])
    }
  })
})

describe.skipIf(!live)('scopes narrower than the request', () => {
  const env = () => requireStack(live)
  const OWN_RECORD = 'Observation/ai-nodule-rll'
  const ownObservation = { resourceType: 'Observation', status: 'final', code: { text: 'adversarial scope' }, subject: { reference: `Patient/${A}` } }

  it.serial('confines a resource-type scope to that type, on every node', async () => {
    const [observationRs] = NARROW_SCOPES
    const narrow = await userToken(env(), env().nodes[0], seeded(PATIENT_A), `openid fhirUser ${observationRs}`)
    for (const node of env().nodes) {
      expect((await fhir(env(), node, narrow.accessToken, 'Observation')).status).toBe(200)
      for (const path of ['Condition', `Patient/${A}`, `Patient/${A}/$everything`, 'DiagnosticReport']) {
        const res = await fhir(env(), node, narrow.accessToken, path)
        expect(res.status, `${path} on ${node}`).toBe(403)
        expect(resourcesNaming(res.body, A)).toEqual([])
      }
      expect((await fhir(env(), node, narrow.accessToken, 'Observation', { body: ownObservation })).status).toBe(403)
    }
  })

  it.serial('refuses writes to a read-only token, v1 and wildcard alike, and to a read-only practitioner', async () => {
    const [, observationRead] = NARROW_SCOPES
    const tokens = [
      (await userToken(env(), env().nodes[0], seeded(PATIENT_A), `openid fhirUser ${observationRead}`)).accessToken,
      (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken,
      (await userToken(env(), env().nodes[0], seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken,
    ]
    for (const token of tokens) {
      for (const node of env().nodes) {
        for (const [method, path, body] of [['POST', 'Observation', ownObservation], ['PUT', OWN_RECORD, { ...ownObservation, id: 'ai-nodule-rll' }], ['DELETE', OWN_RECORD, undefined]] as const) {
          const res = await fhir(env(), node, token, path, { method, body })
          expect(res.status, `${method} ${path} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
        }
      }
    }
    expect((await fhir(env(), env().nodes[0], tokens[1], OWN_RECORD)).status).toBe(200)
  })
})
