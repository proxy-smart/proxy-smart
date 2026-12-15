// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { RevokedTokenList } from '../src/lib/revoked-tokens'
import type { FeedRow, SharedFeedBackend } from '../src/lib/cache/shared-feed'

const inFiveMinutes = () => Math.floor(Date.now() / 1000) + 300

class FakeRevocationBackend implements SharedFeedBackend {
  readonly rows: FeedRow[] = []
  failing = false

  async add(value: string, expiresAt: number): Promise<void> {
    if (this.failing) throw new Error('database unreachable')
    this.rows.push({ id: this.rows.length + 1, value, expiresAt })
  }

  insert(row: FeedRow): void {
    this.rows.push(row)
  }

  async after(id: number, now: number): Promise<FeedRow[]> {
    if (this.failing) throw new Error('database unreachable')
    return this.rows.filter((row) => row.id > id && row.expiresAt > now)
  }

  dispose(): void {}
}

function nodes(shared: SharedFeedBackend | null) {
  const a = new RevokedTokenList({ shared, syncIntervalMs: 0 })
  const b = new RevokedTokenList({ shared, syncIntervalMs: 0 })
  return { a, b, dispose: () => { a.dispose(); b.dispose() } }
}

describe('revoked access tokens', () => {
  it('is refused on the node that revoked it at once', async () => {
    const { a, dispose } = nodes(null)
    await a.revoke('tok-1', inFiveMinutes())
    expect(a.isRevoked('tok-1')).toBe(true)
    expect(a.isRevoked('tok-2')).toBe(false)
    dispose()
  })

  it('reaches every other node on its next sync', async () => {
    const shared = new FakeRevocationBackend()
    const { a, b, dispose } = nodes(shared)
    await a.revoke('tok-1', inFiveMinutes())

    expect(b.isRevoked('tok-1')).toBe(false)
    await b.sync()
    expect(b.isRevoked('tok-1')).toBe(true)
    dispose()
  })

  it('picks up rows added since the last sync, and skips ones already expired', async () => {
    const shared = new FakeRevocationBackend()
    const { a, b, dispose } = nodes(shared)
    await a.revoke('expired', Math.floor(Date.now() / 1000) - 1)
    await a.revoke('live', inFiveMinutes())

    await b.sync()
    await a.revoke('later', inFiveMinutes())
    await b.sync()

    expect(b.isRevoked('expired')).toBe(false)
    expect(b.isRevoked('live')).toBe(true)
    expect(b.isRevoked('later')).toBe(true)
    dispose()
  })

  it('still refuses the token locally while the shared store is down', async () => {
    const shared = new FakeRevocationBackend()
    shared.failing = true
    const { a, b, dispose } = nodes(shared)

    await a.revoke('tok-1', inFiveMinutes())
    await b.sync()

    expect(a.isRevoked('tok-1')).toBe(true)
    expect(b.isRevoked('tok-1')).toBe(false)
    dispose()
  })

  it('picks up a row that becomes visible after a higher id was already read', async () => {
    const shared = new FakeRevocationBackend()
    const { b, dispose } = nodes(shared)
    const expiresAt = Date.now() + 300_000
    shared.insert({ id: 2, value: 'committed-first', expiresAt })

    await b.sync()
    shared.insert({ id: 1, value: 'committed-second', expiresAt })
    await b.sync()

    expect(b.isRevoked('committed-first')).toBe(true)
    expect(b.isRevoked('committed-second')).toBe(true)
    dispose()
  })
})
