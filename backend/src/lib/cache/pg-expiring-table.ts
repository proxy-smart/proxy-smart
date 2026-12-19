// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '../../config'
import { logger } from '../logger'
import { getSharedPool, schemaOnce } from '../pg-pool'
import { CircuitBreaker } from '../resilience/circuit-breaker'

export interface SqlResult {
  rows: Array<Record<string, unknown>>
  rowCount: number | null
}

/** What the shared stores need from Postgres; a `pg` Pool satisfies it. */
export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<SqlResult>
}

export interface PgTableOptions {
  /** Connection source, the shared pool by default. */
  client?: () => SqlClient
  /** How often expired rows are deleted. 0 leaves purging to the caller. */
  purgeIntervalMs?: number
  outage?: OutageNoticeOptions
}

export interface OutageNoticeOptions {
  /** How long a failed store is skipped before one call probes it; PG_OUTAGE_COOLDOWN_MS by default. */
  cooldownMs?: number
  now?: () => number
}

export interface PgExpiringTableOptions extends PgTableOptions {
  /** A constant identifier, never user input. */
  name: string
  /** Column definitions; `expires_at` (epoch ms) is added. */
  columns: string
  /** Columns introduced after the table first shipped, added to existing tables in place. */
  addedColumns?: readonly string[]
  /** Further indexes, each a column list such as `journal, at`. */
  indexes?: readonly string[]
}

const DEFAULT_PURGE_INTERVAL_MS = 60_000

/** How long a write on another node may stay unseen here, for every store that polls the shared database. */
export const SHARED_SYNC_INTERVAL_MS = 5_000

/** Ids are handed out before commit, so a row can land below one a sync already read; each sync re-reads this many. */
export const SYNC_LOOKBACK_IDS = 500


function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Logs the first failure of an outage and the recovery, not every failed call in between.
 * While down, calls skip the database and answer their fallback until a cooldown passes, then one call probes it.
 */
export class OutageNotice {
  private down = false
  private readonly breaker: CircuitBreaker

  constructor(private readonly store: string, options: OutageNoticeOptions = {}) {
    this.breaker = new CircuitBreaker({
      cooldownMs: () => options.cooldownMs ?? config.database.outageCooldownMs,
      ...(options.now ? { now: options.now } : {}),
    })
  }

  failed(operation: string, error: unknown): void {
    this.breaker.failed()
    if (this.down) return
    this.down = true
    logger.security.warn(`${this.store}: shared Postgres store unavailable, serving this node's memory only`, {
      operation,
      error: message(error),
    })
  }

  recovered(): void {
    this.breaker.succeeded()
    if (!this.down) return
    this.down = false
    logger.security.info(`${this.store}: shared Postgres store reachable again`)
  }

  /** Runs one shared-store call, answering `fallback` while the store is down. */
  attempt<T>(operation: string, run: () => Promise<T>, fallback: T): Promise<T> {
    return this.attemptOr(operation, run, () => fallback)
  }

  /** Like attempt, with the fallback computed only when the store is down. */
  async attemptOr<T>(operation: string, run: () => Promise<T>, fallback: () => T | Promise<T>): Promise<T> {
    if (!this.breaker.allow()) return fallback()
    try {
      const result = await run()
      this.recovered()
      return result
    } catch (error) {
      this.failed(operation, error)
      return fallback()
    }
  }
}

/** A table of rows that expire, created on first use and purged on a timer. */
export class PgExpiringTable {
  readonly name: string
  readonly outage: OutageNotice
  /** Creates the table once; await it before a query that also reads this table from another's. */
  readonly ensureCreated: () => Promise<void>
  private purgeTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: PgExpiringTableOptions) {
    this.name = options.name
    this.outage = new OutageNotice(options.name, options.outage)
    this.ensureCreated = schemaOnce(() => this.client(), this.name, [
      `CREATE TABLE IF NOT EXISTS ${this.name} (${options.columns}, expires_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS ${this.name}_expires_at_idx ON ${this.name} (expires_at)`,
      ...(options.addedColumns ?? []).map((column) => `ALTER TABLE ${this.name} ADD COLUMN IF NOT EXISTS ${column}`),
      ...(options.indexes ?? []).map((columns) =>
        `CREATE INDEX IF NOT EXISTS ${this.name}_${columns.replace(/\W+/g, '_')}_idx ON ${this.name} (${columns})`),
    ])
    const interval = options.purgeIntervalMs ?? DEFAULT_PURGE_INTERVAL_MS
    if (interval > 0) {
      this.purgeTimer = setInterval(() => void this.outage.attempt('purge', () => this.purge(), 0), interval)
      this.purgeTimer.unref?.()
    }
  }

  async query(text: string, values: unknown[] = []): Promise<SqlResult> {
    await this.ensureCreated()
    return this.client().query(text, values)
  }

  /** Deletes expired rows and returns how many went. */
  async purge(now = Date.now()): Promise<number> {
    const result = await this.query(`DELETE FROM ${this.name} WHERE expires_at <= $1`, [now])
    return result.rowCount ?? 0
  }

  dispose(): void {
    if (this.purgeTimer) clearInterval(this.purgeTimer)
    this.purgeTimer = null
  }

  private client(): SqlClient {
    return (this.options.client ?? getSharedPool)()
  }
}
