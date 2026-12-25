// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '../config'
import { SHARED_SYNC_INTERVAL_MS } from './cache/pg-expiring-table'
import { PostgresFeedBackend, SharedFeed, type SharedFeedBackend } from './cache/shared-feed'
import { logger } from './logger'
import { hasDatabaseUrl } from './pg-pool'
import { forEachTenant } from './tenant-resolver'

/** Outlasts a short database outage on a node that still has to read the change. */
const CHANGE_TTL_MS = 10 * 60_000

/** Reads the current realm's settings again; false when they could not be read. */
export type SettingsReload = () => Promise<boolean>

/** Tells every node which realm's saved settings changed, and has each node read them again until it succeeds. */
export class SettingsChanges {
  private readonly feed: SharedFeed
  private readonly shared: SharedFeedBackend | null
  private readonly stale = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<void> | null = null

  constructor(shared: SharedFeedBackend | null) {
    this.shared = shared
    this.feed = new SharedFeed({ label: 'settings changes', shared, syncIntervalMs: 0, apply: (row) => this.stale.add(row.value) })
  }

  async announce(): Promise<void> {
    const { realm } = config.keycloak
    if (realm) await this.feed.publish(realm, Date.now() + CHANGE_TTL_MS)
  }

  /** Idempotent to call; without a shared database there is no other node to follow. */
  follow(reload: SettingsReload, intervalMs = SHARED_SYNC_INTERVAL_MS): void {
    if (this.timer || !this.shared) return
    this.timer = setInterval(() => void this.catchUp(reload), intervalMs)
    this.timer.unref?.()
  }

  catchUp(reload: SettingsReload): Promise<void> {
    this.running ??= this.reloadStale(reload)
      .catch((error: unknown) => logger.admin.warn('Could not read changed settings, trying again', { error }))
      .finally(() => { this.running = null })
    return this.running
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.feed.dispose()
  }

  private async reloadStale(reload: SettingsReload): Promise<void> {
    await this.feed.sync()
    if (this.stale.size === 0) return
    const pending = new Set(this.stale)
    this.stale.clear()
    try {
      await forEachTenant(async () => {
        const { realm } = config.keycloak
        if (!realm || !pending.has(realm)) return
        if (await reload().catch(() => false)) pending.delete(realm)
        else this.stale.add(realm)
      })
    } catch (error) {
      for (const realm of pending) this.stale.add(realm)
      throw error
    }
  }
}

export const settingsChanges = new SettingsChanges(
  hasDatabaseUrl() ? new PostgresFeedBackend({ name: 'settings_change', column: 'realm' }) : null,
)
