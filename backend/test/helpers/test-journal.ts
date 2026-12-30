// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { t } from 'elysia'
import { EventJournal, type EventJournalConfig, type JournalEvent } from '../../src/lib/events/journal'
import { matchesSchema } from '../../src/lib/type-guards'
import { bucketByHour, countBy, percent, tallyBy, topEntries } from '../../src/lib/events/aggregate'

export interface TestEvent extends JournalEvent {
  kind: string
  ok: boolean
  clientId?: string
}

const TestEventSchema = t.Object({
  id: t.String(),
  timestamp: t.String(),
  kind: t.String(),
  ok: t.Boolean(),
  clientId: t.Optional(t.String()),
})

export interface TestAnalytics {
  total: number
  successRate: number
  byKind: Record<string, number>
  topClients: Array<[string, number]>
  hourlyStats: Array<{ hour: string; ok: number; failed: number }>
}

export type JournalOverrides = Partial<Omit<EventJournalConfig<TestEvent>, 'isEvent' | 'channel'>>

/** A concrete journal over `logDir`; the file store unless `postgres` is passed. */
export class TestJournal extends EventJournal<TestEvent, TestAnalytics> {
  constructor(logDir: string, overrides: JournalOverrides = {}) {
    super({
      logSubdir: 'unused',
      logFilename: 'events.jsonl',
      idPrefix: 'test',
      channel: { error() {}, warn() {}, info() {}, debug() {} },
      isEvent: matchesSchema(TestEventSchema),
      logDir,
      postgres: null,
      analyticsRefreshMs: 0,
      ...overrides,
    })
  }

  async write(data: Omit<TestEvent, 'id' | 'timestamp'>): Promise<void> {
    await this.record({ ...data, ...this.stamp() })
  }

  find(opts?: { limit?: number; since?: Date; kind?: string; clientId?: string }): TestEvent[] {
    return this.selectEvents(
      opts,
      event => !opts?.kind || event.kind === opts.kind,
      event => !opts?.clientId || event.clientId === opts.clientId,
    )
  }

  /** How often the analytics were computed. */
  computations = 0

  protected computeAnalytics(recent: TestEvent[]): TestAnalytics {
    this.computations++
    return {
      total: recent.length,
      successRate: percent(recent.filter(event => event.ok).length, recent.length, { round: true }),
      byKind: countBy(recent, event => event.kind),
      topClients: topEntries(tallyBy(recent, event => event.clientId)),
      hourlyStats: bucketByHour(
        recent,
        () => ({ ok: 0, failed: 0 }),
        (bucket, event) => {
          if (event.ok) bucket.ok++
          else bucket.failed++
        },
      ),
    }
  }
}
