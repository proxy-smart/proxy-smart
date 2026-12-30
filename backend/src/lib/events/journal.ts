// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Event journal: the substrate under every events logger. A store (the shared Postgres, else this node's
 * JSONL file), a ring buffer, pub/sub, bootstrap and analytics. Subclasses own only their event shape,
 * filters and aggregation.
 */

import { mkdir, rename, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { join } from 'path'
import { config } from '../../config'
import { hasDatabaseUrl } from '../pg-pool'
import { SHARED_SYNC_INTERVAL_MS, type PgTableOptions } from '../cache/pg-expiring-table'
import { FileJournalStore, toJsonl, type JournalCodec, type JournalEvent, type JournalLogChannel, type JournalStore } from './journal-store'
import { PostgresJournalStore } from './pg-journal-store'
import { currentTenant, tenantStorageKey } from '../tenant-context'

export type { JournalEvent, JournalLogChannel } from './journal-store'

export interface EventJournalConfig<TEvent> {
  /** Accepts a persisted line as an event; lines from older or corrupt files that fail it are skipped. */
  isEvent: (value: unknown) => value is TEvent
  /** Subdirectory under logs/, e.g. 'oauth-metrics'. */
  logSubdir: string
  /** JSONL filename, e.g. 'oauth-events.jsonl'. */
  logFilename: string
  /** Prefix for generated event ids and log lines, e.g. 'oauth'. */
  idPrefix: string
  channel: JournalLogChannel
  ringBufferSize?: number
  /** Age limit when loading from the store; omit to take the newest ring buffer's worth. */
  loadWindowMs?: number
  /** Window analytics are computed over. Defaults to 24h. */
  analyticsWindowMs?: number
  /** Snapshot analytics to this file in the log dir on every pass. */
  analyticsFilename?: string
  /** Absolute log directory, overriding logs/<logSubdir>. Tests point it at a temp dir. */
  logDir?: string
  /** Strips what must not be kept, such as who a user is beyond their id; an older log is rewritten through it on load. */
  redact?: (event: TEvent) => TEvent
  /** The shared Postgres store; by default the deployment's database when one is configured, null for this node's file. */
  postgres?: PgTableOptions | null
  /** How long the shared store keeps an event. Defaults to MONITORING_EVENT_RETENTION_DAYS. */
  retentionMs?: number
  /** How often a node picks up what the others wrote to the shared store; 0 leaves it to sync(). */
  syncIntervalMs?: number
  /** How often analytics are recomputed and published while events arrive; 0 does both on every write. */
  analyticsRefreshMs?: number
}

/** What the monitoring and websocket route factories need from a journal. */
export interface MonitoringLogger<TEvent, TAnalytics> {
  subscribe(cb: (event: TEvent) => void): () => void
  subscribeAnalytics(cb: (analytics: TAnalytics) => void): () => void
  getRecentEvents(opts?: { limit?: number }): TEvent[]
  getAnalytics(): TAnalytics | null
}

export const DEFAULT_RING_BUFFER_SIZE = 1000
/** A tenant's journals keep fewer events in memory; the shared store keeps them all. */
export const TENANT_RING_BUFFER_SIZE = 200
export const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_ANALYTICS_WINDOW_MS = DAY_MS
/** Recomputing on every event cost more CPU than serving the request it recorded. */
const DEFAULT_ANALYTICS_REFRESH_MS = 1000

export abstract class EventJournal<TEvent extends JournalEvent, TAnalytics> {
  protected readonly logDir: string
  /** The journal's name in the shared store and its log directory; a tenant's is prefixed with its realm. */
  protected readonly journalName: string
  protected readonly ringBufferSize: number
  protected readonly analyticsWindowMs: number
  protected readonly channel: JournalLogChannel
  protected events: TEvent[] = []
  protected analytics: TAnalytics | null = null

  private readonly analyticsFile: string | null
  private readonly subscribers = new Set<(event: TEvent) => void>()
  private readonly analyticsSubscribers = new Set<(analytics: TAnalytics) => void>()
  private readonly store: JournalStore<TEvent>
  private readonly shared: PostgresJournalStore<TEvent> | null
  private syncTimer: ReturnType<typeof setInterval> | null = null
  private readonly analyticsRefreshMs: number
  private analyticsStale = false
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private initialized = false

  constructor(protected readonly journalConfig: EventJournalConfig<TEvent>) {
    this.journalName = tenantStorageKey(journalConfig.logSubdir)
    const tenant = currentTenant()
    this.logDir = journalConfig.logDir
      ? (tenant ? join(journalConfig.logDir, this.journalName) : journalConfig.logDir)
      : join(process.cwd(), 'logs', this.journalName)
    this.channel = journalConfig.channel
    this.shared = this.createSharedStore()
    this.store = this.shared ?? this.fileStore()
    this.analyticsFile = journalConfig.analyticsFilename
      ? join(this.logDir, journalConfig.analyticsFilename)
      : null
    this.ringBufferSize = journalConfig.ringBufferSize ?? (tenant ? TENANT_RING_BUFFER_SIZE : DEFAULT_RING_BUFFER_SIZE)
    this.analyticsWindowMs = journalConfig.analyticsWindowMs ?? DEFAULT_ANALYTICS_WINDOW_MS
    this.analyticsRefreshMs = journalConfig.analyticsRefreshMs ?? DEFAULT_ANALYTICS_REFRESH_MS
  }

  /** Domain aggregation over the analytics window. */
  protected abstract computeAnalytics(recent: TEvent[]): TAnalytics

  async initialize(): Promise<void> {
    if (this.initialized) return

    if (!existsSync(this.logDir)) {
      await mkdir(this.logDir, { recursive: true })
    }

    await this.importLocalLog()
    const since = this.journalConfig.loadWindowMs ? Date.now() - this.journalConfig.loadWindowMs : null
    this.events = await this.store.load({ since, limit: this.ringBufferSize })
    this.afterLoad()
    await this.refreshAnalytics()
    this.initialized = true

    const interval = this.journalConfig.syncIntervalMs ?? SHARED_SYNC_INTERVAL_MS
    if (this.store.shared && interval > 0) {
      this.syncTimer = setInterval(() => void this.sync(), interval)
      this.syncTimer.unref?.()
    }
    this.channel.info(`${this.journalConfig.idPrefix} events logger initialized`, {
      eventsLoaded: this.events.length,
      store: this.store.shared ? 'postgres' : 'file',
    })
  }

  /** Takes in what other nodes wrote to the shared store since the last pass. */
  async sync(): Promise<void> {
    const known = new Set(this.events.map(event => event.id))
    const arrived = (await this.store.pull(this.ringBufferSize)).filter(event => !known.has(event.id))
    if (arrived.length === 0) return

    this.events = [...arrived, ...this.events]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .slice(0, this.ringBufferSize)
    for (const event of arrived.reverse()) this.notify(event)
    await this.refreshAnalytics()
  }

  /** The whole log as JSONL, oldest first; this node's buffer while the shared store is unreachable. */
  async exportJsonl(): Promise<string> {
    return (await this.store.exportJsonl()) ?? toJsonl([...this.events].reverse())
  }

  dispose(): void {
    if (this.syncTimer) clearInterval(this.syncTimer)
    this.syncTimer = null
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    this.refreshTimer = null
    this.store.dispose()
  }

  // ─── Write path ──────────────────────────────────────────────

  /** Id and timestamp for a new event, so subclasses keep their own event type. */
  protected stamp(): { id: string; timestamp: string } {
    return {
      id: `${this.journalConfig.idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      timestamp: new Date().toISOString(),
    }
  }

  /** Append and notify, then leave the analytics stale: the single-event write path. */
  protected async record(event: TEvent): Promise<void> {
    await this.append(event)
    if (this.analyticsRefreshMs === 0) return this.refreshAnalytics()
    this.analyticsStale = true
    this.scheduleRefresh()
  }

  /** One refresh per interval however many events arrive, and none while nobody is told: a reader recomputes what is stale. */
  private scheduleRefresh(): void {
    if (this.refreshTimer || (!this.analyticsFile && this.analyticsSubscribers.size === 0)) return
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refreshAnalytics()
    }, this.analyticsRefreshMs)
    this.refreshTimer.unref?.()
  }

  /** Append to the ring buffer and the store, then notify; analytics are left alone, so a batch writer refreshes once. */
  protected async append(unredacted: TEvent, opts?: { dedupe?: boolean }): Promise<void> {
    if (opts?.dedupe && this.events.some(existing => existing.id === unredacted.id)) return
    const event = this.redact(unredacted)

    this.events.unshift(event)
    if (this.events.length > this.ringBufferSize) {
      this.events.length = this.ringBufferSize
    }

    await this.store.append(event)
    this.notify(event)
  }

  private notify(event: TEvent): void {
    for (const cb of this.subscribers) {
      try { cb(event) } catch { /* a subscriber must not break the writer */ }
    }
  }

  // ─── Read path ───────────────────────────────────────────────

  /** Events in the analytics window, newest first. */
  protected eventsInWindow(): TEvent[] {
    const cutoff = Date.now() - this.analyticsWindowMs
    return this.events.filter(event => Date.parse(event.timestamp) >= cutoff)
  }

  /** Newest-first copy narrowed by the common options and any domain predicates. */
  protected selectEvents(
    opts?: { limit?: number; since?: Date },
    ...predicates: Array<(event: TEvent) => boolean>
  ): TEvent[] {
    let result = [...this.events]

    for (const predicate of predicates) {
      result = result.filter(predicate)
    }
    if (opts?.since) {
      const since = opts.since.getTime()
      result = result.filter(event => Date.parse(event.timestamp) >= since)
    }
    if (opts?.limit) {
      result = result.slice(0, opts.limit)
    }
    return result
  }

  getRecentEvents(opts?: { limit?: number; since?: Date }): TEvent[] {
    return this.selectEvents(opts)
  }

  getAnalytics(): TAnalytics | null {
    if (this.analyticsStale) {
      this.analytics = this.computeAnalytics(this.eventsInWindow())
      this.analyticsStale = false
    }
    return this.analytics
  }

  getEventCount(): number {
    return this.events.length
  }

  getEventCapacity(): number {
    return this.ringBufferSize
  }

  getThroughputPerMinute(): number {
    const cutoff = Date.now() - 60_000
    return this.events.filter(event => Date.parse(event.timestamp) >= cutoff).length
  }

  // ─── Pub/sub ─────────────────────────────────────────────────

  subscribe(cb: (event: TEvent) => void): () => void {
    this.subscribers.add(cb)
    return () => { this.subscribers.delete(cb) }
  }

  subscribeAnalytics(cb: (analytics: TAnalytics) => void): () => void {
    this.analyticsSubscribers.add(cb)
    if (this.analyticsStale) this.scheduleRefresh()
    return () => { this.analyticsSubscribers.delete(cb) }
  }

  // ─── Analytics ───────────────────────────────────────────────

  protected async refreshAnalytics(): Promise<void> {
    try {
      this.analyticsStale = false
      const analytics = this.computeAnalytics(this.eventsInWindow())
      this.analytics = analytics

      if (this.analyticsFile) {
        await writeFile(this.analyticsFile, JSON.stringify(analytics, null, 2))
      }
      for (const cb of this.analyticsSubscribers) {
        try { cb(analytics) } catch { /* a subscriber must not break the writer */ }
      }
    } catch (error) {
      this.channel.error(`Failed to recalculate ${this.journalConfig.idPrefix} analytics`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // ─── Bootstrap ───────────────────────────────────────────────

  /** Runs after the ring buffer is populated from the store. */
  protected afterLoad(): void { /* overridden where the load feeds further state */ }

  private redact(event: TEvent): TEvent {
    return this.journalConfig.redact ? this.journalConfig.redact(event) : event
  }

  private codec(): JournalCodec<TEvent> {
    return { isEvent: this.journalConfig.isEvent, redact: (event: TEvent) => this.redact(event) }
  }

  private fileStore(): FileJournalStore<TEvent> {
    return new FileJournalStore(join(this.logDir, this.journalConfig.logFilename), this.codec(), this.channel, this.journalConfig.idPrefix)
  }

  private createSharedStore(): PostgresJournalStore<TEvent> | null {
    const { postgres } = this.journalConfig
    const options = postgres === undefined ? (hasDatabaseUrl() ? {} : null) : postgres
    if (!options) return null
    return new PostgresJournalStore({
      ...options,
      journal: this.journalName,
      codec: this.codec(),
      retentionMs: this.journalConfig.retentionMs ?? config.monitoring.eventRetentionDays * DAY_MS,
    })
  }

  /** A node that kept its log on disk before the shared store moves it in once, then renames the file so it is not read again. */
  private async importLocalLog(): Promise<void> {
    const file = join(this.logDir, this.journalConfig.logFilename)
    if (!this.shared || !existsSync(file)) return
    const events = await this.fileStore().load({ since: null, limit: Number.MAX_SAFE_INTEGER })
    if (!(await this.shared.importEvents(events))) return
    try {
      await rename(file, `${file}.imported`)
      this.channel.info(`Moved the ${this.journalConfig.idPrefix} event log into the shared store`, { events: events.length })
    } catch (error) {
      this.channel.error(`Failed to retire the ${this.journalConfig.idPrefix} event log after moving it`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
