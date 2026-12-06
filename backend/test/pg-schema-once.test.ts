// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { schemaOnce } from '../src/lib/pg-pool'

function recordingClient(failures: number) {
  const sent: string[] = []
  let remaining = failures
  return {
    sent,
    client: {
      async query(text: string): Promise<unknown> {
        sent.push(text)
        if (remaining > 0) {
          remaining -= 1
          throw new Error('connection refused')
        }
        return { rows: [] }
      },
    },
  }
}

describe('schemaOnce', () => {
  it('runs the DDL once for callers that race on first use', async () => {
    const { sent, client } = recordingClient(0)
    const ready = schemaOnce(() => client, 'probe_table', ['CREATE TABLE IF NOT EXISTS probe_table (id TEXT)'])

    await Promise.all([ready(), ready(), ready()])
    await ready()

    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('CREATE TABLE IF NOT EXISTS probe_table')
  })

  it('tries again on the next call after the database was unreachable', async () => {
    const { sent, client } = recordingClient(1)
    const ready = schemaOnce(() => client, 'probe_table', ['CREATE TABLE IF NOT EXISTS probe_table (id TEXT)'])

    await expect(ready()).rejects.toThrow('connection refused')
    await ready()

    expect(sent).toHaveLength(2)
  })

  it('reports a missing database as a failed call rather than throwing synchronously', async () => {
    const ready = schemaOnce(() => {
      throw new Error('no database configured')
    }, 'probe_table', [])

    await expect(ready()).rejects.toThrow('no database configured')
  })

  it('refuses a name that is not a plain identifier before any SQL is built', () => {
    expect(() => schemaOnce(() => recordingClient(0).client, 'probe; DROP TABLE x', [])).toThrow('Invalid schema name')
  })
})
