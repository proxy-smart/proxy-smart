// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isLaunchSession, type ILaunchContextStore, type LaunchContextStoreOptions, type LaunchSession } from '@proxy-smart/auth'
import { logger } from '../logger'
import { PgExpiringTable, type PgTableOptions } from './pg-expiring-table'

const TABLE = 'smart_launch_session'

const DEFAULT_TTL_MS = 10 * 60 * 1000

/** SMART launch sessions in Postgres, so the callback, pickers and token exchange may land on any node. */
export class PostgresLaunchStore implements ILaunchContextStore {
  private readonly table: PgExpiringTable
  private readonly ttlMs: number

  constructor(options: PgTableOptions & Pick<LaunchContextStoreOptions, 'ttlMs'> = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.table = new PgExpiringTable({
      ...options,
      name: TABLE,
      columns: `session_key TEXT PRIMARY KEY, session JSONB NOT NULL,
        auth_code_hash TEXT GENERATED ALWAYS AS (session ->> 'authCodeHash') STORED`,
      indexes: ['auth_code_hash'],
    })
  }

  async set(key: string, session: LaunchSession): Promise<void> {
    await this.table.query(
      `INSERT INTO ${TABLE} (session_key, session, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (session_key) DO UPDATE SET session = EXCLUDED.session, expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(session), Date.now() + this.ttlMs],
    )
  }

  async get(key: string): Promise<LaunchSession | null> {
    const result = await this.table.query(`SELECT session FROM ${TABLE} WHERE session_key = $1 AND expires_at > $2`, [key, Date.now()])
    return this.parse(key, result.rows[0]?.session)
  }

  async update(key: string, partial: Partial<LaunchSession>): Promise<boolean> {
    const removed = Object.entries(partial).filter(([, value]) => value === undefined).map(([field]) => field)
    const result = await this.table.query(
      `UPDATE ${TABLE} SET session = (session - $2::text[]) || $3::jsonb WHERE session_key = $1 AND expires_at > $4`,
      [key, removed, JSON.stringify(partial), Date.now()],
    )
    return (result.rowCount ?? 0) > 0
  }

  async delete(key: string): Promise<boolean> {
    const result = await this.table.query(`DELETE FROM ${TABLE} WHERE session_key = $1`, [key])
    return (result.rowCount ?? 0) > 0
  }

  async findByAuthCode(authCodeHash: string): Promise<[string, LaunchSession] | null> {
    const result = await this.table.query(
      `SELECT session_key, session FROM ${TABLE} WHERE auth_code_hash = $1 AND expires_at > $2 LIMIT 1`,
      [authCodeHash, Date.now()],
    )
    const row = result.rows[0]
    if (!row || typeof row.session_key !== 'string') return null
    const session = this.parse(row.session_key, row.session)
    return session ? [row.session_key, session] : null
  }

  async size(): Promise<number> {
    const result = await this.table.query(`SELECT count(*)::int AS n FROM ${TABLE} WHERE expires_at > $1`, [Date.now()])
    return Number(result.rows[0]?.n ?? 0)
  }

  purge(): Promise<number> {
    return this.table.purge()
  }

  dispose(): void {
    this.table.dispose()
  }

  private parse(key: string, value: unknown): LaunchSession | null {
    if (value === undefined) return null
    if (isLaunchSession(value)) return value
    logger.auth.warn('Launch session store: discarded an invalid shared row', { key: key.slice(0, 8) + '...' })
    return null
  }
}
