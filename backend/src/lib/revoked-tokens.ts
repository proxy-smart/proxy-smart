// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { TtlCache } from './cache/ttl-cache'
import { PostgresFeedBackend, SharedFeed, type SharedFeedBackend } from './cache/shared-feed'
import type { PgTableOptions } from './cache/pg-expiring-table'
import { hasDatabaseUrl } from './pg-pool'

/** No access token outlives this, so neither does its revocation. */
const MAX_REMEMBERED_MS = 24 * 60 * 60 * 1000
const MAX_JTI_LENGTH = 128

export class PostgresRevocationBackend extends PostgresFeedBackend {
  constructor(options: PgTableOptions = {}) {
    super({ ...options, name: 'revoked_access_token', column: 'jti' })
  }
}

/**
 * The jti of every access token revoked through this proxy, until it would have expired anyway.
 * Keycloak records the revocation for introspection; this lets the proxy's own JWT check honour
 * it. The check reads memory only; other nodes pick a revocation up on their next sync.
 */
export class RevokedTokenList {
  private readonly local = new TtlCache<true>({ ttlMs: MAX_REMEMBERED_MS, maxEntries: 100_000, cleanupIntervalMs: 5 * 60 * 1000 })
  private readonly feed: SharedFeed

  constructor(options: { shared?: SharedFeedBackend | null; syncIntervalMs?: number } = {}) {
    this.feed = new SharedFeed({
      label: 'revoked access tokens',
      shared: options.shared ?? null,
      syncIntervalMs: options.syncIntervalMs,
      apply: (row, now) => this.local.set(row.value, true, Math.min(row.expiresAt - now, MAX_REMEMBERED_MS)),
    })
  }

  /** `exp` is the token's expiry in epoch seconds. */
  async revoke(jti: string, exp?: number): Promise<void> {
    if (jti.length === 0 || jti.length > MAX_JTI_LENGTH) return
    const now = Date.now()
    const expiresAt = Math.min(exp === undefined ? now + MAX_REMEMBERED_MS : exp * 1000, now + MAX_REMEMBERED_MS)
    if (expiresAt <= now) return
    this.local.set(jti, true, expiresAt - now)
    await this.feed.publish(jti, expiresAt)
  }

  isRevoked(jti: unknown): boolean {
    return typeof jti === 'string' && this.local.has(jti)
  }

  sync(): Promise<void> {
    return this.feed.sync()
  }

  dispose(): void {
    this.feed.dispose()
    this.local.dispose()
  }
}

export const revokedTokens = new RevokedTokenList({ shared: hasDatabaseUrl() ? new PostgresRevocationBackend() : null })

export function markTokenRevoked(jti: string, exp?: number): Promise<void> {
  return revokedTokens.revoke(jti, exp)
}

export function isTokenRevoked(jti: unknown): boolean {
  return revokedTokens.isRevoked(jti)
}
