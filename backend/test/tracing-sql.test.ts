// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it } from 'bun:test'
import { SpanKind, trace } from '@opentelemetry/api'
import { mockLoggerModule } from './helpers/mock-logger'
import { useSuiteEnv } from './helpers/test-env'
import { exportedText, useInMemoryTracing } from './helpers/tracing'

mockLoggerModule()

const PARAMETER = 'param-value-private-0815'

function message(type: string, payload = ''): Buffer {
  const body = Buffer.from(payload, 'utf-8')
  const header = Buffer.alloc(5)
  header.write(type, 0, 'ascii')
  header.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([header, body])
}

const READY = message('Z', 'I')
const STARTED = Buffer.concat([message('R', '\0\0\0\0'), READY])
const DONE = Buffer.concat([message('C', 'SELECT 0\0'), READY])
const EXTENDED_DONE = Buffer.concat([message('1'), message('2'), message('n'), DONE])

/** Just enough of the Postgres wire protocol to answer every statement with zero rows. */
const postgres = Bun.listen<{ started: boolean }>({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    open(socket) {
      socket.data = { started: false }
    },
    data(socket, chunk) {
      if (!socket.data.started) {
        socket.data.started = true
        socket.write(STARTED)
        return
      }
      if (chunk[0] === 'Q'.charCodeAt(0)) socket.write(DONE)
      else if (chunk.includes(Buffer.from([0x53, 0, 0, 0, 4]))) socket.write(EXTENDED_DONE)
    },
  },
})
afterAll(() => postgres.stop(true))

useSuiteEnv({ DATABASE_URL: `postgresql://u:p@127.0.0.1:${postgres.port}/db` })
const spans = useInMemoryTracing()

const { getSharedPool, withTransaction } = await import('../src/lib/pg-pool')
const { statementSummary } = await import('../src/lib/tracing/sql-spans')

describe('PostgreSQL spans', () => {
  it('names a statement by its verb and first table', () => {
    expect(statementSummary('SELECT value FROM admin_config WHERE key = $1')).toEqual({ operation: 'SELECT', collection: 'admin_config' })
    expect(statementSummary('  insert into app_state (id) values ($1)')).toEqual({ operation: 'INSERT', collection: 'app_state' })
    expect(statementSummary('CREATE TABLE IF NOT EXISTS shl_sessions (id text)')).toEqual({ operation: 'CREATE', collection: 'shl_sessions' })
    expect(statementSummary('BEGIN')).toEqual({ operation: 'BEGIN' })
    expect(statementSummary(`CREATE DATABASE "${PARAMETER}"`)).toEqual({ operation: 'CREATE' })
  })

  it('skips leading comments in linear time', () => {
    expect(statementSummary('-- note\n /* block */ select 1 from app_state')).toEqual({ operation: 'SELECT', collection: 'app_state' })
    expect(statementSummary('/* never closed SELECT')).toEqual({ operation: 'QUERY' })
    const started = performance.now()
    expect(statementSummary(`/*${'*//*'.repeat(50_000)}`)).toEqual({ operation: 'QUERY' })
    expect(performance.now() - started).toBeLessThan(250)
  })

  it.serial('gives each shared-pool query a child span without its text or parameters', async () => {
    spans.reset()
    await trace.getTracer('test').startActiveSpan('request', async (outer) => {
      await getSharedPool().query('SELECT value FROM admin_config WHERE key = $1', [PARAMETER])
      await withTransaction(getSharedPool(), (client) => client.query('UPDATE app_state SET version = $1 WHERE id = $2', [2, PARAMETER]))
      outer.end()
    })

    const found = spans.getFinishedSpans()
    const outer = found.find((span) => span.name === 'request')
    const queries = found.filter((span) => span.attributes['db.system.name'] === 'postgresql')
    expect(queries.map((span) => span.name)).toEqual(['SELECT admin_config', 'BEGIN', 'UPDATE app_state', 'COMMIT'])
    for (const span of queries) {
      expect(span.kind).toBe(SpanKind.CLIENT)
      expect(span.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId)
    }
    const text = exportedText(queries)
    expect(text).not.toContain(PARAMETER)
    expect(text).not.toContain('WHERE')
    expect(text).not.toContain('postgresql://')
  })
})
