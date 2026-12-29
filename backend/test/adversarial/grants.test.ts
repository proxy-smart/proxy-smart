// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import {
  backendToken, clientAssertion, elapsedUntil, errorCode, fhir, introspect, publicFhirBase, realmToken, refresh, revoke, tokenRequest, tokensFrom, userToken,
  type HttpResult, type Tokens,
} from './client'
import {
  ADMIN_SERVICE, NARROW_SCOPES, PATIENT_A, PATIENT_B, PRACTITIONER, PUBLIC_CLIENT, REALM, SHORT_LIVED_CLIENT, requireStack, seeded, stackEnv,
} from './fixtures'
import { b64url, decodePart } from './jwt'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const [OBSERVATION_RS] = NARROW_SCOPES
const WIDE = 'openid fhirUser patient/*.read'
const SYNC_BOUND_MS = SHARED_SYNC_INTERVAL_MS + 1_500

const claimsOf = (res: HttpResult): Record<string, unknown> => (isRecord(res.body) ? res.body : {})

describe.skipIf(!live)('token introspection', () => {
  const env = () => requireStack(live)
  let tokens: Tokens

  beforeAll(async () => {
    tokens = await userToken(env(), env().nodes[0], seeded(PATIENT_A), WIDE)
  })

  it.serial('tells an authenticated resource server what the token grants, on the node that did not issue it (control)', async () => {
    for (const node of env().nodes) {
      const answer = claimsOf(await introspect(node, tokens.accessToken, { client: ADMIN_SERVICE }))
      expect(answer).toMatchObject({ active: true, client_id: PUBLIC_CLIENT, patient: A })
      expect([typeof answer.iss, typeof answer.sub, typeof answer.exp]).toEqual(['string', 'string', 'number'])
      expect(String(answer.scope).split(' ')).toContain('patient/*.read')
    }
  })

  it.serial('answers nobody who does not authenticate: no credentials, a public client id, a wrong secret', async () => {
    for (const node of env().nodes) {
      for (const caller of [{}, { fields: { client_id: PUBLIC_CLIENT } }, { client: { ...ADMIN_SERVICE, secret: 'adversarial' } }]) {
        const res = await introspect(node, tokens.accessToken, caller)
        expect(res.status, `${node} ${JSON.stringify(caller)}`).toBeOneOf([400, 401])
        expect(claimsOf(res).active).toBeUndefined()
        expect(res.text).not.toContain(A)
      }
    }
  })

  it.serial('answers no bearer whose token lacks the introspection scope, for their own token or another\'s', async () => {
    const other = await userToken(env(), env().nodes[0], PATIENT_B, WIDE)
    for (const node of env().nodes) {
      for (const subject of [tokens.accessToken, other.accessToken]) {
        const res = await introspect(node, subject, { bearer: tokens.accessToken })
        expect(res.status).toBe(403)
        expect(errorCode(res.body)).toBe('insufficient_scope')
        expect(res.text).not.toContain(B)
      }
    }
  })

  it.serial(`reports a token and its refresh token revoked on node 1 inactive on node 2 within ${SYNC_BOUND_MS} ms, with none of their claims`, async () => {
    const [n1, n2] = env().nodes
    const own = await userToken(env(), n1, seeded(PATIENT_A), WIDE)
    expect(claimsOf(await introspect(n2, own.accessToken, { client: ADMIN_SERVICE })).active).toBe(true)
    expect((await revoke(n1, own.accessToken)).status).toBe(200)
    expect((await revoke(n1, own.refreshToken ?? '')).status).toBe(200)
    const inactiveOnN2 = async (token: string) => claimsOf(await introspect(n2, token, { client: ADMIN_SERVICE })).active === false
    expect(await elapsedUntil(() => inactiveOnN2(own.accessToken), SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
    expect(await elapsedUntil(() => inactiveOnN2(own.refreshToken ?? ''), SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
    for (const token of [own.accessToken, own.refreshToken ?? '']) {
      const res = await introspect(n2, token, { client: ADMIN_SERVICE })
      expect(Object.keys(claimsOf(res))).toEqual(['active'])
      expect(res.text).not.toContain(A)
    }
  })

  it.serial('reports a forged token inactive and gives none of the context stored under its jti', async () => {
    const [header, , signature] = tokens.accessToken.split('.')
    const forged = `${header}.${b64url({ ...decodePart(tokens.accessToken, 1), azp: 'adversarial' })}.${signature}`
    for (const node of env().nodes) {
      const res = await introspect(node, forged, { client: ADMIN_SERVICE })
      expect(claimsOf(res).active).toBe(false)
      expect(res.text).not.toContain(A)
    }
  })
})

describe.skipIf(!live)('token revocation', () => {
  const env = () => requireStack(live)
  const reads = async (token: string, node: string) => (await fhir(env(), node, token, `Patient/${A}`)).status

  it.serial('revokes nothing for a forged token that carries the jti of a live one', async () => {
    const { accessToken } = await userToken(env(), env().nodes[0], seeded(PATIENT_A), WIDE)
    const [header, payload, signature] = accessToken.split('.')
    const forged = [
      `${header}.${b64url({ ...decodePart(accessToken, 1), scope: 'openid' })}.${signature}`,
      `${b64url({ alg: 'none', typ: 'JWT' })}.${payload}.`,
      `${header}.${payload}.${Buffer.alloc(256).toString('base64url')}`,
    ]
    for (const token of forged) {
      for (const node of env().nodes) {
        await revoke(node, token)
        expect(await reads(accessToken, node)).toBe(200)
      }
    }
  })

  it.serial('refuses a client the revocation of a token issued to another', async () => {
    const { accessToken, refreshToken } = await userToken(env(), env().nodes[0], seeded(PATIENT_A), WIDE)
    for (const node of env().nodes) {
      for (const token of [accessToken, refreshToken ?? '']) {
        expect((await revoke(node, token, SHORT_LIVED_CLIENT)).status).toBeGreaterThanOrEqual(400)
      }
      expect(await reads(accessToken, node)).toBe(200)
      expect((await refresh(node, refreshToken ?? '')).status).toBe(200)
    }
  })
})

describe.skipIf(!live)('scopes wider than the grant', () => {
  const env = () => requireStack(live)
  const readsOnlyObservations = async (res: HttpResult, detail: string) => {
    if (res.status !== 200) return expect(res.status, detail).toBeOneOf([400, 401, 403])
    const { accessToken } = tokensFrom(res)
    for (const node of env().nodes) {
      for (const path of ['Condition', `Patient/${A}`, `Patient/${B}`]) {
        expect((await fhir(env(), node, accessToken, path)).status, `${detail}: ${path} on ${node}`).toBeOneOf([401, 403])
      }
    }
  }

  it.serial('gives a refresh no scope the sign-in did not grant', async () => {
    const { refreshToken } = await userToken(env(), env().nodes[0], seeded(PATIENT_A), `openid fhirUser ${OBSERVATION_RS}`)
    for (const node of env().nodes) {
      for (const scope of [WIDE, 'openid fhirUser user/*.read', 'system/*.read']) {
        await readsOnlyObservations(await refresh(node, refreshToken ?? '', { scope }), scope)
      }
    }
  })

  it.serial('gives a token exchange no scope the subject token did not carry', async () => {
    const { accessToken } = await userToken(env(), env().nodes[0], seeded(PATIENT_A), `openid fhirUser ${OBSERVATION_RS}`)
    for (const node of env().nodes) {
      for (const client of [PUBLIC_CLIENT, SHORT_LIVED_CLIENT]) {
        for (const scope of [WIDE, 'openid fhirUser user/*.read']) {
          await readsOnlyObservations(await tokenRequest(node, {
            grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', client_id: client, scope, resource: publicFhirBase(env()),
            subject_token: accessToken, subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          }), `${client} ${scope}`)
        }
      }
    }
  })

  it.serial('gives a backend service no patient, user or launch grant, and no refresh token', async () => {
    for (const node of env().nodes) {
      const granted = await backendToken(env(), node, await clientAssertion(env()))
      expect(claimsOf(granted).refresh_token).toBeUndefined()
      expect(Number(claimsOf(granted).expires_in)).toBeLessThanOrEqual(300)
      for (const scope of ['patient/*.read', 'user/*.read', 'launch/patient']) {
        const res = await backendToken(env(), node, await clientAssertion(env()), scope)
        if (res.status !== 200) expect(errorCode(res.body)).toBe('invalid_scope')
        else expect((await fhir(env(), node, tokensFrom(res).accessToken, `Patient/${A}`)).status, scope).toBeOneOf([401, 403])
      }
    }
  })

  it.serial('gives a user no system scope', async () => {
    for (const user of [PATIENT_A, PRACTITIONER]) {
      const res = await tokenRequest(env().nodes[0], {
        grant_type: 'password', client_id: PUBLIC_CLIENT, ...seeded(user), scope: 'openid system/*.read', resource: publicFhirBase(env()),
      })
      if (res.status !== 200) expect(res.status).toBe(400)
      else expect((await fhir(env(), env().nodes[1], tokensFrom(res).accessToken, 'Patient')).status).toBeOneOf([401, 403])
    }
  })

  it.serial('accepts no token of the realm asked for at Keycloak directly without the FHIR audience', async () => {
    const token = await realmToken(env().keycloakUrl, REALM, seeded(PATIENT_A), WIDE)
    for (const node of env().nodes) {
      const own = await fhir(env(), node, token, `Patient/${B}`)
      expect(own.status).toBeOneOf([401, 403])
    }
  })
})
