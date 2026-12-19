// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterAll } from 'bun:test'
import { join } from 'path'
import { tmpdir } from 'os'
import { existsSync, readFileSync } from 'fs'
import { Pool } from 'pg'
import { z } from 'zod'
import type { SqlClient } from '../src/lib/cache/pg-expiring-table'
import { randomSuffix, withDisposableDir, writeJsonl } from './helpers/jsonl-log'
import { TestJournal, type JournalOverrides } from './helpers/test-journal'

const url = process.env.TEST_DATABASE_URL
const pool = url ? new Pool({ connectionString: url, max: 4 }) : null
const client = (): SqlClient => {
  if (!pool) throw new Error('TEST_DATABASE_URL is not set')
  return pool
}

afterAll(async () => {
  await pool?.end()
})

/** Journals of one deployment share a name; a unique one keeps concurrent tests apart. */
function sharedJournal(logSubdir: string, overrides: JournalOverrides = {}): TestJournal {
  return new TestJournal(join(tmpdir(), `journal-${randomSuffix()}`), {
    logSubdir,
    postgres: { client, purgeIntervalMs: 0 },
    syncIntervalMs: 0,
    ...overrides,
  })
}

async function withNodes(count: number, overrides: JournalOverrides, body: (nodes: TestJournal[]) => Promise<void>): Promise<void> {
  const name = `shared${randomSuffix()}`
  const nodes = Array.from({ length: count }, () => sharedJournal(name, overrides))
  try {
    for (const node of nodes) await node.initialize()
    await body(nodes)
  } finally {
    for (const node of nodes) node.dispose()
  }
}

const JournalLine = z.looseObject({ kind: z.string() })

const lines = (jsonl: string): Array<{ kind: string }> => jsonl.trim().split('\n').filter(Boolean).map((line) => JournalLine.parse(JSON.parse(line)))

describe.skipIf(!url)('an event journal on the shared Postgres', () => {
  it('shows every node the events another node wrote', async () => {
    await withNodes(2, {}, async ([a, b]) => {
      await a.write({ kind: 'from-a', ok: true })
      await b.write({ kind: 'from-b', ok: false })
      await a.sync()
      await b.sync()

      expect(a.getRecentEvents().map((e) => e.kind).sort()).toEqual(['from-a', 'from-b'])
      expect(b.getRecentEvents().map((e) => e.kind).sort()).toEqual(['from-a', 'from-b'])
      expect(a.getAnalytics()?.total).toBe(2)
    })
  })

  it('tells subscribers about events picked up from another node, once', async () => {
    await withNodes(2, {}, async ([a, b]) => {
      const seen: string[] = []
      b.subscribe((event) => seen.push(event.kind))
      await a.write({ kind: 'remote', ok: true })
      await b.sync()
      await b.sync()

      expect(seen).toEqual(['remote'])
    })
  })

  it('keeps the log across a restart, with no file on the node', async () => {
    const name = `restart${randomSuffix()}`
    const first = sharedJournal(name)
    await first.initialize()
    await first.write({ kind: 'before-restart', ok: true })
    first.dispose()

    const second = sharedJournal(name)
    try {
      await second.initialize()
      expect(second.getRecentEvents().map((e) => e.kind)).toEqual(['before-restart'])
    } finally {
      second.dispose()
    }
  })

  it('exports what every node wrote, oldest first', async () => {
    await withNodes(2, {}, async ([a, b]) => {
      await a.write({ kind: 'first', ok: true })
      await b.write({ kind: 'second', ok: true })

      expect(lines(await a.exportJsonl()).map((e) => e.kind)).toEqual(['first', 'second'])
    })
  })

  it('drops events past their retention', async () => {
    await withNodes(1, { retentionMs: -1 }, async ([a]) => {
      await a.write({ kind: 'expired', ok: true })
      expect(await a.exportJsonl()).toBe('')
    })
  })

  it('moves the log a node kept on disk into the shared store once', async () => {
    await withDisposableDir(join(tmpdir(), `journal-${randomSuffix()}`), async (dir) => {
      const now = Date.now()
      writeJsonl(dir, [
        { id: `old-${randomSuffix()}`, timestamp: new Date(now - 60_000).toISOString(), kind: 'from-disk', ok: true },
        { id: `stale-${randomSuffix()}`, timestamp: new Date(now - 10 * 86_400_000).toISOString(), kind: 'past-retention', ok: true },
      ])
      const name = `import${randomSuffix()}`
      const node = new TestJournal(dir, { logSubdir: name, postgres: { client, purgeIntervalMs: 0 }, syncIntervalMs: 0, retentionMs: 86_400_000 })
      const other = sharedJournal(name)
      try {
        await node.initialize()
        await other.initialize()

        expect(other.getRecentEvents().map((e) => e.kind)).toEqual(['from-disk'])
        expect(existsSync(join(dir, 'events.jsonl'))).toBe(false)
        expect(readFileSync(join(dir, 'events.jsonl.imported'), 'utf8')).toContain('from-disk')
      } finally {
        node.dispose()
        other.dispose()
      }
    })
  })

  it('stores the redacted event for every node', async () => {
    await withNodes(2, { redact: (event) => ({ ...event, clientId: undefined }) }, async ([a, b]) => {
      await a.write({ kind: 'login', ok: true, clientId: 'secret-client' })
      await b.sync()

      expect(b.getRecentEvents()[0]?.clientId).toBeUndefined()
      expect(await b.exportJsonl()).not.toContain('secret-client')
    })
  })
})

describe('an event journal whose Postgres is down', () => {
  const down: SqlClient = { query: async () => { throw new Error('connection refused') } }

  it('keeps serving this node from memory and writes no file', async () => {
    await withDisposableDir(join(tmpdir(), `journal-${randomSuffix()}`), async (dir) => {
      const journal = new TestJournal(dir, { postgres: { client: () => down, purgeIntervalMs: 0 }, syncIntervalMs: 0 })
      try {
        await journal.initialize()
        await journal.write({ kind: 'during-outage', ok: true })
        await journal.sync()

        expect(journal.getRecentEvents().map((e) => e.kind)).toEqual(['during-outage'])
        expect(lines(await journal.exportJsonl()).map((e) => e.kind)).toEqual(['during-outage'])
        expect(existsSync(join(dir, 'events.jsonl'))).toBe(false)
      } finally {
        journal.dispose()
      }
    })
  })

  it.skipIf(!url)('writes the events it held once Postgres is back', async () => {
    let reachable = false
    const flaky: SqlClient = { query: (text, values) => reachable ? client().query(text, values) : down.query(text, values) }
    const name = `outage${randomSuffix()}`
    let now = Date.now()
    const node = sharedJournal(name, { postgres: { client: () => flaky, purgeIntervalMs: 0, outage: { cooldownMs: 5_000, now: () => now } } })
    const other = sharedJournal(name)
    try {
      await node.initialize()
      await node.write({ kind: 'held', ok: true })
      reachable = true
      now += 5_000
      await node.sync()
      await other.initialize()

      expect(other.getRecentEvents().map((e) => e.kind)).toEqual(['held'])
    } finally {
      node.dispose()
      other.dispose()
    }
  })
})
