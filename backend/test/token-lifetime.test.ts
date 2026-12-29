// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { markTokenRevoked } from '../src/lib/revoked-tokens'
import { watchTokenLifetime, type TokenLifetimeOptions } from '../src/lib/token-lifetime'

const unsigned = (claims: Record<string, unknown>) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`
const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds

function watch(token: string, options: Partial<TokenLifetimeOptions> = {}) {
  let endings = 0
  const lifetime = watchTokenLifetime(token, { authenticate: async () => ({}), onEnded: () => { endings++ }, recheckMs: 20, ...options })
  return { lifetime, endings: () => endings }
}

describe('a channel bound to the token it was opened with', () => {
  it('ends once the token is revoked on this node, before any recheck, and only once', async () => {
    const { lifetime, endings } = watch(unsigned({ jti: 'lifetime-revoked', exp: inSeconds(300) }), { recheckMs: 60_000 })
    expect(lifetime.ended()).toBe(false)
    await markTokenRevoked('lifetime-revoked', inSeconds(300))
    expect(lifetime.ended()).toBe(true)
    expect(lifetime.ended()).toBe(true)
    expect(endings()).toBe(1)
  })

  it('ends at expiry without being asked', async () => {
    const { endings } = watch(unsigned({ exp: inSeconds(0) }), { recheckMs: 60_000 })
    await Bun.sleep(50)
    expect(endings()).toBe(1)
  })

  it('ends on the recheck that no longer authenticates, and checks no more after', async () => {
    let accepted = true
    let checks = 0
    const { endings } = watch(unsigned({ exp: inSeconds(300) }), { authenticate: async () => { checks++; if (!accepted) throw new Error('refused') } })
    await Bun.sleep(70)
    expect(endings()).toBe(0)
    accepted = false
    await Bun.sleep(70)
    const after = checks
    await Bun.sleep(70)
    expect(endings()).toBe(1)
    expect(checks).toBe(after)
  })

  it('keeps an opaque token until a recheck refuses it, and stops checking once stopped', async () => {
    let checks = 0
    const { lifetime, endings } = watch('opaque-admin-token', { authenticate: async () => { checks++ } })
    await Bun.sleep(70)
    expect(lifetime.ended()).toBe(false)
    lifetime.stop()
    const stoppedAt = checks
    await Bun.sleep(70)
    expect(checks).toBe(stoppedAt)
    expect(endings()).toBe(0)
  })
})
