// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it } from 'bun:test'
import { Pool } from 'pg'
import { useSuiteEnv } from './helpers/test-env'
import { sharedPoolConfig } from '../src/lib/pg-pool'

const CONNECT_MS = 200
const STATEMENT_MS = 600
useSuiteEnv({ PG_CONNECT_TIMEOUT_MS: String(CONNECT_MS), PG_STATEMENT_TIMEOUT_MS: String(STATEMENT_MS) })

const AUTH_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0])
const READY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49])

/** Accepts connections and never says a word. */
const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })

/** Completes the startup handshake, then never answers a query. */
const stalled = Bun.listen<{ started: boolean }>({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    open(socket) {
      socket.data = { started: false }
    },
    data(socket) {
      if (socket.data.started) return
      socket.data.started = true
      socket.write(Buffer.concat([AUTH_OK, READY]))
    },
  },
})

const pools: Pool[] = []
function poolAt(port: number): Pool {
  const pool = new Pool(sharedPoolConfig(`postgresql://u:p@127.0.0.1:${port}/db`))
  pool.on('error', () => {})
  pools.push(pool)
  return pool
}

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)))
  silent.stop(true)
  stalled.stop(true)
})

async function settleTime(work: Promise<unknown>, started: number): Promise<{ ms: number; error: unknown }> {
  try {
    await work
    return { ms: performance.now() - started, error: null }
  } catch (error) {
    return { ms: performance.now() - started, error }
  }
}

describe('shared pool deadlines', () => {
  it('rejects a query when the server accepts but never answers', async () => {
    const started = performance.now()
    const { ms, error } = await settleTime(poolAt(silent.port).query('SELECT 1'), started)
    expect(error).toBeInstanceOf(Error)
    expect(ms).toBeLessThan(CONNECT_MS + 400)
  })

  it('rejects a query the server never answers at the statement deadline', async () => {
    const started = performance.now()
    const { ms, error } = await settleTime(poolAt(stalled.port).query('SELECT 1'), started)
    expect(error).toBeInstanceOf(Error)
    expect(ms).toBeGreaterThanOrEqual(STATEMENT_MS - 50)
    expect(ms).toBeLessThan(STATEMENT_MS + 1_400)
  })

  it('rejects the eleventh concurrent query at the connect deadline while ten hold every connection', async () => {
    const pool = poolAt(stalled.port)
    const started = performance.now()
    const runs = Array.from({ length: 11 }, () => settleTime(pool.query('SELECT 1'), started))
    const results = await Promise.all(runs)
    const fastest = [...results].sort((a, b) => a.ms - b.ms)
    expect(results.every((r) => r.error instanceof Error)).toBe(true)
    expect(fastest[0].ms).toBeLessThan(STATEMENT_MS - 150)
    expect(String(fastest[0].error)).toContain('timeout')
    expect(fastest.slice(1).every((r) => r.ms >= STATEMENT_MS - 50)).toBe(true)
  })
})
