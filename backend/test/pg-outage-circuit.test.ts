// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { OutageNotice, type SqlClient } from '../src/lib/cache/pg-expiring-table'
import { PostgresJournalStore } from '../src/lib/events/pg-journal-store'
import type { JournalEvent } from '../src/lib/events/journal-store'

const COOLDOWN_MS = 5_000

function manualClock() {
  let now = 1_000_000
  return { now: () => now, advance: (ms: number) => { now += ms } }
}

function countingBackend() {
  const state = { calls: 0, up: false }
  const run = async (): Promise<string> => {
    state.calls += 1
    if (!state.up) throw new Error('connection refused')
    return 'shared'
  }
  return { state, run }
}

describe('OutageNotice as a circuit breaker', () => {
  it('skips the database for the cooldown after a failure, then lets exactly one probe through', async () => {
    const clock = manualClock()
    const notice = new OutageNotice('probe store', { cooldownMs: COOLDOWN_MS, now: clock.now })
    const backend = countingBackend()

    expect(await notice.attempt('read', backend.run, 'memory')).toBe('memory')
    expect(backend.state.calls).toBe(1)

    const during = await Promise.all(Array.from({ length: 10 }, () => notice.attempt('read', backend.run, 'memory')))
    expect(during.every((value) => value === 'memory')).toBe(true)
    expect(backend.state.calls).toBe(1)

    clock.advance(COOLDOWN_MS)
    backend.state.up = true
    const after = await Promise.all(Array.from({ length: 10 }, () => notice.attempt('read', backend.run, 'memory')))
    expect(backend.state.calls).toBe(2)
    expect(after.filter((value) => value === 'shared')).toHaveLength(1)

    expect(await notice.attempt('read', backend.run, 'memory')).toBe('shared')
    expect(backend.state.calls).toBe(3)
  })

  it('opens again for a full cooldown when the probe fails', async () => {
    const clock = manualClock()
    const notice = new OutageNotice('probe store', { cooldownMs: COOLDOWN_MS, now: clock.now })
    const backend = countingBackend()

    await notice.attempt('read', backend.run, 'memory')
    clock.advance(COOLDOWN_MS)
    await notice.attempt('read', backend.run, 'memory')
    expect(backend.state.calls).toBe(2)

    clock.advance(COOLDOWN_MS - 1)
    await notice.attempt('read', backend.run, 'memory')
    expect(backend.state.calls).toBe(2)
  })

  it('holds journal events without touching the database during the cooldown and writes them with one probe', async () => {
    const clock = manualClock()
    const sent: string[] = []
    let up = false
    const client: SqlClient = {
      query: async (text) => {
        sent.push(text)
        if (!up) throw new Error('connection refused')
        return { rows: [], rowCount: 0 }
      },
    }
    const store = new PostgresJournalStore<JournalEvent>({
      client: () => client,
      purgeIntervalMs: 0,
      outage: { cooldownMs: COOLDOWN_MS, now: clock.now },
      journal: 'probe',
      codec: { isEvent: (value): value is JournalEvent => typeof value === 'object' && value !== null, redact: (event) => event },
      retentionMs: 60_000,
    })
    try {
      const event = (id: string): JournalEvent => ({ id, timestamp: new Date().toISOString() })
      await store.append(event('a'))
      const afterFirst = sent.length
      await store.append(event('b'))
      await store.append(event('c'))
      expect(sent.length).toBe(afterFirst)

      clock.advance(COOLDOWN_MS)
      up = true
      await store.append(event('d'))
      const inserts = sent.filter((text) => text.includes('INSERT INTO event_journal'))
      expect(inserts).toHaveLength(1)
    } finally {
      store.dispose()
    }
  })
})
