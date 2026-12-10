// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { PgExpiringTable, type PgTableOptions } from '../cache/pg-expiring-table'
import { toJsonl, type JournalCodec, type JournalEvent, type JournalLoad, type JournalStore } from './journal-store'

const TABLE = 'event_journal'

/** One clock for every node, so a pull never misses a row stamped by a node whose clock runs behind. */
const DB_NOW_MS = `(extract(epoch from clock_timestamp()) * 1000)::bigint`

/** A pull re-reads this far back, covering inserts that committed after a newer row was already pulled. */
const PULL_OVERLAP_MS = 15_000

/** Expired rows are hours to days past their window, so purging every few minutes is plenty. */
const PURGE_INTERVAL_MS = 10 * 60_000

const EXPORT_PAGE = 1000

const IMPORT_BATCH = 500

/** Events held while Postgres was down, bounded like a ring buffer. */
const MAX_PENDING = 2000

export interface PostgresJournalOptions<TEvent> extends PgTableOptions {
  /** The journal's key in the shared table, a constant such as `admin-audit`. */
  journal: string
  codec: JournalCodec<TEvent>
  retentionMs: number
}

/** A journal's events in the shared Postgres, so every node shows and exports the same log and it outlives the node. */
export class PostgresJournalStore<TEvent extends JournalEvent> implements JournalStore<TEvent> {
  readonly shared = true
  private readonly table: PgExpiringTable
  private pending: TEvent[] = []
  private cursor = 0

  constructor(private readonly options: PostgresJournalOptions<TEvent>) {
    this.table = new PgExpiringTable({
      client: options.client,
      purgeIntervalMs: options.purgeIntervalMs ?? PURGE_INTERVAL_MS,
      name: TABLE,
      columns: 'journal TEXT NOT NULL, id TEXT NOT NULL, at BIGINT NOT NULL, stored_at BIGINT NOT NULL, event JSONB NOT NULL, PRIMARY KEY (journal, id)',
      indexes: ['journal, at', 'journal, stored_at'],
    })
  }

  async append(event: TEvent): Promise<void> {
    this.pending = [...this.pending, event].slice(-MAX_PENDING)
    await this.flush()
  }

  async load({ since, limit }: JournalLoad): Promise<TEvent[]> {
    await this.flush()
    return this.table.outage.attempt('load', async () => {
      const result = await this.table.query(
        `SELECT event, stored_at::float8 AS stored_at FROM ${TABLE}
         WHERE journal = $1 AND at >= $2 AND expires_at > $3 ORDER BY at DESC LIMIT $4`,
        [this.options.journal, since ?? 0, Date.now(), limit],
      )
      return this.read(result.rows)
    }, [])
  }

  async pull(limit: number): Promise<TEvent[]> {
    await this.flush()
    return this.table.outage.attempt('pull', async () => {
      const result = await this.table.query(
        `SELECT event, stored_at::float8 AS stored_at FROM ${TABLE}
         WHERE journal = $1 AND stored_at > $2 AND expires_at > $3 ORDER BY stored_at DESC LIMIT $4`,
        [this.options.journal, this.cursor - PULL_OVERLAP_MS, Date.now(), limit],
      )
      return this.read(result.rows)
    }, [])
  }

  async exportJsonl(): Promise<string | null> {
    await this.flush()
    return this.table.outage.attempt('export', async () => {
      const events: TEvent[] = []
      let after: { at: number; id: string } = { at: -1, id: '' }
      for (;;) {
        const result = await this.table.query(
          `SELECT event, at::float8 AS at, id FROM ${TABLE}
           WHERE journal = $1 AND expires_at > $2 AND (at, id) > ($3, $4) ORDER BY at, id LIMIT $5`,
          [this.options.journal, Date.now(), after.at, after.id, EXPORT_PAGE],
        )
        events.push(...this.read(result.rows))
        const last = result.rows[result.rows.length - 1]
        if (!last || result.rows.length < EXPORT_PAGE) break
        after = { at: Number(last.at), id: String(last.id) }
      }
      return toJsonl(events)
    }, null)
  }

  dispose(): void {
    this.table.dispose()
  }

  /** Copies a node's earlier log in, skipping events already past retention; false when Postgres could not take it. */
  async importEvents(events: readonly TEvent[]): Promise<boolean> {
    const cutoff = Date.now() - this.options.retentionMs
    const kept = events.filter(event => Date.parse(event.timestamp) > cutoff)
    for (let start = 0; start < kept.length; start += IMPORT_BATCH) {
      const written = await this.table.outage.attempt('import', () => this.insert(kept.slice(start, start + IMPORT_BATCH)), false)
      if (!written) return false
    }
    return true
  }

  /** Writes what is held, oldest first; on failure it stays held for the next call. */
  private async flush(): Promise<void> {
    if (this.pending.length === 0) return
    const batch = [...this.pending]
    const written = await this.table.outage.attempt('append', () => this.insert(batch), false)
    if (written) {
      const stored = new Set(batch)
      this.pending = this.pending.filter(event => !stored.has(event))
    }
  }

  private async insert(batch: readonly TEvent[]): Promise<boolean> {
    if (batch.length === 0) return true
    const values: unknown[] = []
    const rows = batch.map((event, index) => {
      const at = Date.parse(event.timestamp)
      const stamped = Number.isFinite(at) ? at : Date.now()
      values.push(this.options.journal, event.id, stamped, JSON.stringify(event), stamped + this.options.retentionMs)
      const p = index * 5
      return `($${p + 1}, $${p + 2}, $${p + 3}, ${DB_NOW_MS}, $${p + 4}::jsonb, $${p + 5})`
    })
    await this.table.query(
      `INSERT INTO ${TABLE} (journal, id, at, stored_at, event, expires_at) VALUES ${rows.join(', ')}
       ON CONFLICT (journal, id) DO NOTHING`,
      values,
    )
    return true
  }

  private read(rows: ReadonlyArray<Record<string, unknown>>): TEvent[] {
    const events: TEvent[] = []
    for (const row of rows) {
      const storedAt = Number(row.stored_at)
      if (Number.isFinite(storedAt) && storedAt > this.cursor) this.cursor = storedAt
      if (this.options.codec.isEvent(row.event)) events.push(this.options.codec.redact(row.event))
    }
    return events
  }
}
