// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { createHmac, createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from 'crypto'
import { backendToken, clientAssertion, publicFhirBase, tokenRequest, type HttpResult } from './client'
import { BACKEND_CLIENT, PUBLIC_CLIENT, REALM, backendClientKey, requireStack, stackEnv } from './fixtures'
import { b64url, decodePart } from './jwt'

const live = stackEnv()
const seconds = (fromNow: number): number => Math.floor(Date.now() / 1000) + fromNow

function refused(res: HttpResult, detail: string): void {
  expect(res.status, `${detail}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 401])
  expect(res.text, detail).not.toContain('access_token')
}

describe.skipIf(!live)('client assertions the token endpoint must refuse', () => {
  const env = () => requireStack(live)
  let foreignKey: KeyObject
  const tokenUrl = () => `${env().publicUrl}/auth/token`

  beforeAll(() => {
    foreignKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  })

  const variants: Record<string, () => Promise<string>> = {
    'valid for longer than five minutes': () => clientAssertion(env(), { claims: { exp: seconds(3600) } }),
    'expired': () => clientAssertion(env(), { claims: { exp: seconds(-120) } }),
    'without exp': () => clientAssertion(env(), { claims: { exp: undefined } }),
    'without jti': () => clientAssertion(env(), { claims: { jti: undefined } }),
    'without aud': () => clientAssertion(env(), { claims: { aud: undefined } }),
    'addressed to the FHIR server': () => clientAssertion(env(), { claims: { aud: publicFhirBase(env()) } }),
    'addressed to Keycloak behind the proxy': () => clientAssertion(env(), { claims: { aud: `${env().keycloakUrl}/realms/${REALM}/protocol/openid-connect/token` } }),
    'addressed to a second audience as well': () => clientAssertion(env(), { claims: { aud: [tokenUrl(), 'https://elsewhere.example.org/token'] } }),
    'whose subject is another client': () => clientAssertion(env(), { claims: { sub: PUBLIC_CLIENT } }),
    'issued in the name of another client': () => clientAssertion(env(), { claims: { iss: PUBLIC_CLIENT, sub: PUBLIC_CLIENT } }),
    'signed by another key under the registered kid': () => clientAssertion(env(), { key: foreignKey }),
    'signed by an unregistered key': () => clientAssertion(env(), { key: foreignKey, header: { kid: 'adversarial' } }),
    'signed by an unregistered key it embeds': () =>
      clientAssertion(env(), { key: foreignKey, header: { kid: 'adversarial', jwk: createPublicKey(foreignKey).export({ format: 'jwk' }) } }),
    'naming a key set the client did not register': () => clientAssertion(env(), { header: { jku: `${env().publicUrl}/.well-known/jwks.json` } }),
    'without a kid': () => clientAssertion(env(), { header: { kid: undefined } }),
    'signed with an algorithm the configuration does not list': () => clientAssertion(env(), { header: { alg: 'RS256' } }),
    'without a signature': async () => {
      const payload = (await clientAssertion(env())).split('.')[1]
      return `${b64url({ alg: 'none', typ: 'JWT', kid: backendClientKey().kid })}.${payload}.`
    },
    'signed with the public key as an HMAC secret': async () => {
      const { kid, jwk } = backendClientKey()
      const pem = createPublicKey({ key: { kty: 'RSA', n: String(jwk.n), e: String(jwk.e) }, format: 'jwk' }).export({ type: 'spki', format: 'pem' })
      const input = `${b64url({ alg: 'HS384', typ: 'JWT', kid })}.${(await clientAssertion(env())).split('.')[1]}`
      return `${input}.${createHmac('sha384', pem).update(input).digest('base64url')}`
    },
    'whose claims changed after signing': async () => {
      const [header, , signature] = (await clientAssertion(env())).split('.')
      return `${header}.${b64url({ ...decodePart(await clientAssertion(env()), 1), jti: randomUUID() })}.${signature}`
    },
  }

  it.serial('issues a token for a valid assertion on every node (control)', async () => {
    for (const node of env().nodes) {
      const res = await backendToken(env(), node, await clientAssertion(env()))
      expect(res.status, res.text.slice(0, 200)).toBe(200)
    }
  })

  for (const [name, assertion] of Object.entries(variants)) {
    it.serial(`refuses an assertion ${name}, on every node`, async () => {
      for (const node of env().nodes) refused(await backendToken(env(), node, await assertion()), node)
    })
  }

  it.serial('refuses a valid assertion beside the client_id of another client, or under another assertion type', async () => {
    const request = { grant_type: 'client_credentials', scope: 'system/*.read', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' }
    for (const node of env().nodes) {
      refused(await tokenRequest(node, { ...request, client_id: PUBLIC_CLIENT, client_assertion: await clientAssertion(env()) }), `${node} client_id`)
      refused(await tokenRequest(node, {
        ...request, client_id: BACKEND_CLIENT, client_assertion: await clientAssertion(env()),
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:saml2-bearer',
      }), `${node} assertion type`)
    }
  })
})
