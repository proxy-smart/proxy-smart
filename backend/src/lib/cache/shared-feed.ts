// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { TtlCache } from './ttl-cache'
import { OutageNotice, PgExpiringTable, SHARED_SYNC_INTERVAL_MS, SYNC_LOOKBACK_IDS, type PgTableOptions } from './pg-expiring-table'

export interface FeedRow {
  id: number
  value: string
  /** Epoch milliseconds */
  expiresAt: number
}

/** Rows every node sees, ordered by an id the database assigns so node clocks never matter. */
export interface SharedFeedBackend {
  add(value: string, expiresAt: number): Promise<void>
  after(id: number, now: number): Promise<FeedRow[]>
  dispose(): void
}

export interface PostgresFeedOptions extends PgTableOptions {
  /** A constant identifier, never user input. */
  name: string
  /** The column holding each row's value; a constant identifier. */
  column: string
}

export class PostgresFeedBackend implements SharedFeedBackend {
  private readonly table: PgExpiringTable
  private readonly name: string
  private readonly column: string

  constructor(options: PostgresFeedOptions) {
    this.name = options.name
    this.column = options.column
    this.table = new PgExpiringTable({ ...options, columns: `id BIGSERIAL PRIMARY KEY, ${options.column} TEXT NOT NULL` })
  }

  async add(value: string, expiresAt: number): Promise<void> {
    await this.table.query(`INSERT INTO ${this.name} (${this.column}, expires_at) VALUES ($1, $2)`, [value, expiresAt])
  }

  async after(id: number, now: number): Promise<FeedRow[]> {
    const result = await this.table.query(
      `SELECT id, ${this.column} AS value, expires_at FROM ${this.name} WHERE id > $1 AND expires_at > $2 ORDER BY id`,
      [id, now],
    )
    return result.rows.flatMap((row) => {
      const rowId = Number(row.id)
      const expiresAt = Number(row.expires_at)
      return typeof row.value === 'string' && Number.isFinite(rowId) && Number.isFinite(expiresAt)
        ? [{ id: rowId, value: row.value, expiresAt }]
        : []
    })
  }

  dispose(): void {
    this.table.dispose()
  }
}

export interface SharedFeedOptions {
  /** Names the feed in outage logs. */
  label: string
  shared: SharedFeedBackend | null
  syncIntervalMs?: number
  /** Called once per row another node (or this one) published, while it is unexpired. */
  apply: (row: FeedRow, now: number) => void
}

/** Publishes values to every node and applies what the others published on each sync. */
export class SharedFeed {
  private readonly shared: SharedFeedBackend | null
  private readonly outage: OutageNotice
  private readonly applied = new TtlCache<true>({ ttlMs: 60_000, maxEntries: 100_000, cleanupIntervalMs: 60_000 })
  private lastId = 0
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: SharedFeedOptions) {
    this.shared = options.shared
    this.outage = new OutageNotice(options.label)
    const interval = options.syncIntervalMs ?? SHARED_SYNC_INTERVAL_MS
    if (this.shared && interval > 0) {
      void this.sync()
      this.timer = setInterval(() => void this.sync(), interval)
      this.timer.unref?.()
    }
  }

  async publish(value: string, expiresAt: number): Promise<void> {
    const shared = this.shared
    if (shared) await this.outage.attempt('publish', () => shared.add(value, expiresAt), undefined)
  }

  async sync(): Promise<void> {
    const shared = this.shared
    if (!shared) return
    const now = Date.now()
    const from = Math.max(0, this.lastId - SYNC_LOOKBACK_IDS)
    for (const row of await this.outage.attempt('sync', () => shared.after(from, now), [])) {
      this.lastId = Math.max(this.lastId, row.id)
      const key = String(row.id)
      if (row.expiresAt <= now || this.applied.has(key)) continue
      this.applied.set(key, true, row.expiresAt - now)
      this.options.apply(row, now)
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.applied.dispose()
    this.shared?.dispose()
  }
}
