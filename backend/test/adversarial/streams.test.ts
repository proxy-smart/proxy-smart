// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { TOKEN_ENDED_CLOSE_CODE } from '../../src/routes/websocket-factory'
import { adminToken, fhir, revoke, userToken } from './client'
import { CHANNELS, GRANTED, OpenChannel, OpenStream, STREAMS, channelAnswers } from './monitor-client'
import { PATIENT_A, PRACTITIONER, SHORT_LIVED_CLIENT, SHORT_LIVED_SECONDS, onTenant, requireStack, seeded, stackEnv, type StackEnv } from './fixtures'
import { decodePart } from './jwt'

const live = stackEnv()
/** A revocation reaches the other node within one sync, and a silent stream must notice it within one more. */
const ENDED_BOUND_MS = 2 * SHARED_SYNC_INTERVAL_MS + 1_500
const EVENTS = ['events_update']

/** OAuth and consent events on both nodes, so every journal has something to send. */
async function activity(env: StackEnv): Promise<void> {
  for (const node of env.nodes) {
    const { accessToken } = await userToken(env, node, seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    await fhir(env, node, accessToken, `Patient/${PATIENT_A.patientId}`)
  }
}

/** Keeps the journals busy until `done` settles or `boundMs` passes. */
async function busyUntil(env: StackEnv, done: Promise<unknown>, boundMs: number): Promise<void> {
  let settled = false
  void done.then(() => { settled = true })
  const started = Date.now()
  while (!settled && Date.now() - started < boundMs) {
    await activity(env)
    await Bun.sleep(500)
  }
}

describe.skipIf(!live)('monitoring streams once the administrator token ends', () => {
  const env = () => requireStack(live)

  for (const path of CHANNELS) {
    it.serial(`closes ${path} on node 2, without a message from the client, once node 1 revoked its token, and sends no event after`, async () => {
      const [n1, n2] = env().nodes
      const token = await adminToken(env(), n1)
      const channel = await OpenChannel.subscribed(n2, path, token)
      try {
        const before = Date.now()
        await activity(env())
        await channel.until('events_update')
        expect(channel.typesSince(before)).toContain('events_update')

        expect((await revoke(n1, token)).status).toBe(200)
        const revokedAt = Date.now()
        await busyUntil(env(), channel.closed, ENDED_BOUND_MS)
        await activity(env())
        expect(channel.typesSince(revokedAt + ENDED_BOUND_MS).filter((type) => EVENTS.includes(type))).toEqual([])
        expect(await Promise.race([channel.closed, Bun.sleep(1_000).then(() => 0)])).toBe(TOKEN_ENDED_CLOSE_CODE)
      } finally {
        channel.close()
      }
    })
  }

  for (const path of STREAMS) {
    it.serial(`ends ${path} on node 2 once node 1 revoked its token, and sends no event after`, async () => {
      const [n1, n2] = env().nodes
      const token = await adminToken(env(), n1)
      const stream = await OpenStream.open(n2, path, token)
      try {
        expect(stream.status).toBe(200)
        const before = Date.now()
        await busyUntil(env(), Bun.sleep(3_000), 3_000)
        expect(stream.dataSince(before).length).toBeGreaterThan(0)

        expect((await revoke(n1, token)).status).toBe(200)
        const revokedAt = Date.now()
        await busyUntil(env(), Bun.sleep(ENDED_BOUND_MS), ENDED_BOUND_MS)
        await activity(env())
        await Bun.sleep(1_000)
        expect(stream.dataSince(revokedAt + ENDED_BOUND_MS)).toEqual([])
        expect(stream.ended).toBe(true)
      } finally {
        stream.close()
      }
    })

    it.serial(`ends ${path} on every node once its token expires, and sends no event after`, async () => {
      for (const node of env().nodes) {
        const token = await adminToken(env(), node, SHORT_LIVED_CLIENT)
        const expiresAt = Number(decodePart(token, 1).exp) * 1000
        const stream = await OpenStream.open(node, path, token)
        try {
          expect(stream.status).toBe(200)
          await busyUntil(env(), Bun.sleep(expiresAt - Date.now() + 2_000), (SHORT_LIVED_SECONDS + 4) * 1000)
          await activity(env())
          await Bun.sleep(1_000)
          expect(stream.dataSince(expiresAt + 1_000)).toEqual([])
          expect(stream.ended).toBe(true)
        } finally {
          stream.close()
        }
      }
    })
  }
})

describe.skipIf(!live)('monitoring streams on the other realm\'s host', () => {
  const env = () => requireStack(live)

  it.serial('grants the deployment administrator no channel and no stream on the tenant host, on every node, while the deployment host serves both (control)', async () => {
    const token = await adminToken(env(), env().nodes[0])
    for (const node of env().nodes) {
      for (const path of CHANNELS) {
        expect(await channelAnswers(node, path, [{ type: 'auth', token }])).toContain('auth_success')
        const types = await channelAnswers(onTenant(node), path, [{ type: 'auth', token }, { type: 'subscribe', data: { subscriptionType: 'events' } }])
        expect(types.filter((type) => GRANTED.includes(type)), `${path} on ${onTenant(node)}`).toEqual([])
        expect(types).toContain('auth_error')
      }
      for (const path of STREAMS) {
        const own = await OpenStream.open(node, path, token)
        own.close()
        expect(own.status).toBe(200)
        const foreign = await OpenStream.open(onTenant(node), path, token)
        foreign.close()
        expect(foreign.status, `${path} on ${onTenant(node)}`).toBeOneOf([401, 403, 404])
        expect(foreign.dataSince(0)).toEqual([])
      }
    }
  })
})
