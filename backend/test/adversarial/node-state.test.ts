// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { createHash, randomBytes } from 'crypto'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { backendToken, clientAssertion, elapsedUntil, errorCode, fhir, publicFhirBase, refresh, revoke, userToken } from './client'
import { PATIENT_A, PRACTITIONER, PUBLIC_CLIENT, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
/** A poll that starts right after the write sees it within one sync interval plus the poll and request time. */
const SYNC_BOUND_MS = SHARED_SYNC_INTERVAL_MS + 1_500
const REDIRECT_URI = 'http://localhost:4567/custom/smart_stu2_2/redirect'

const readOwn = (token: string, node: string) => fhir(requireStack(live), node, token, `Patient/${PATIENT_A.patientId}`)

describe.skipIf(!live)('state one node writes and the other must honour', () => {
  const env = () => requireStack(live)

  it.serial(`refuses an access token revoked on node 1 at once there, and on node 2 within ${SYNC_BOUND_MS} ms`, async () => {
    const [n1, n2] = env().nodes
    const { accessToken } = await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    expect((await readOwn(accessToken, n2)).status).toBe(200)
    expect((await revoke(n1, accessToken)).status).toBe(200)
    expect((await readOwn(accessToken, n1)).status).toBe(401)
    const elapsed = await elapsedUntil(async () => (await readOwn(accessToken, n2)).status === 401, SYNC_BOUND_MS)
    expect(elapsed).toBeLessThanOrEqual(SYNC_BOUND_MS)
  })

  it.serial('refuses a refresh token revoked on node 1 when it is presented to node 2', async () => {
    const [n1, n2] = env().nodes
    const { refreshToken } = await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    expect((await revoke(n1, refreshToken ?? '')).status).toBe(200)
    const reused = await refresh(n2, refreshToken ?? '')
    expect(reused.status).toBe(400)
    expect(errorCode(reused.body)).toBe('invalid_grant')
  })

  it.serial('refuses a private_key_jwt client assertion on node 2 once node 1 accepted it', async () => {
    const [n1, n2] = env().nodes
    const assertion = await clientAssertion(env())
    const first = await backendToken(env(), n1, assertion)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    for (const node of [n2, n1]) {
      const replay = await backendToken(env(), node, assertion)
      expect(replay.status).toBe(400)
      expect(errorCode(replay.body)).toBe('invalid_client')
    }
  })

  it.serial('refuses an EHR launch code on node 2 once node 1 spent it', async () => {
    const [n1, n2] = env().nodes
    const { accessToken } = await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    const mint = await fetch(`${n1}/auth/launch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: PUBLIC_CLIENT, patient: PATIENT_A.patientId, iss: publicFhirBase(env()) }),
    })
    const minted: unknown = await mint.json()
    const launch = isRecord(minted) ? optionalString(minted.launch) : undefined
    expect(mint.status).toBe(200)
    const verifier = randomBytes(32).toString('base64url')
    const authorize = (node: string) => fetch(`${node}/auth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: PUBLIC_CLIENT, redirect_uri: REDIRECT_URI, state: 'adversarial',
      scope: 'launch openid fhirUser patient/*.read', aud: publicFhirBase(env()), launch: launch ?? '',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })}`, { redirect: 'manual' })

    const spent = await authorize(n1)
    expect(spent.status).toBe(302)
    expect(new URL(spent.headers.get('location') ?? '').origin).toBe(env().keycloakUrl)
    for (const node of [n2, n1]) {
      const replay = await authorize(node)
      const location = new URL(replay.headers.get('location') ?? `${REDIRECT_URI}?error=none`)
      expect(location.origin).not.toBe(env().keycloakUrl)
      expect(location.searchParams.get('error')).toBe('invalid_request')
    }
  })
})
