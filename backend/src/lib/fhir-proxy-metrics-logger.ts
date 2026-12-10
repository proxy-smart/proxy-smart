// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * FHIR Proxy Metrics Logger
 *
 * Tracks every proxied FHIR request (status code, latency, resource type,
 * server, client, 429s / errors) over the shared EventJournal.
 */

import { logger } from './logger'
import { EventJournal } from './events/journal'
import { average, bucketByHour, countBy, percent, percentile } from './events/aggregate'
import { config } from '../config'
import { matchesSchema } from './type-guards'
import { FhirProxyEventSchema, type FhirProxyAnalyticsSchemaType, type FhirProxyEventSchemaType } from '@/schemas/monitoring'
import { tenantScoped } from './tenant-scoped'

export type FhirProxyEvent = FhirProxyEventSchemaType
export type FhirProxyAnalytics = FhirProxyAnalyticsSchemaType

const MAX_MEMORY_EVENTS = 2000
/** The dashboard reads second-precision hour keys here. */
const HOUR_SUFFIX = ':00:00'

const isSuccess = (event: FhirProxyEvent): boolean => event.statusCode >= 200 && event.statusCode < 400
const isError = (event: FhirProxyEvent): boolean => event.statusCode >= 400
const isRateLimited = (event: FhirProxyEvent): boolean => event.statusCode === 429

export class FhirProxyMetricsLogger extends EventJournal<FhirProxyEvent, FhirProxyAnalytics> {
  constructor(logDir?: string) {
    super({
      logDir,
      logSubdir: 'fhir-proxy-metrics',
      logFilename: 'fhir-proxy-events.jsonl',
      idPrefix: 'fhir-px',
      channel: logger.fhir,
      isEvent: matchesSchema(FhirProxyEventSchema),
      ringBufferSize: MAX_MEMORY_EVENTS,
      redact: (event) => ({ ...event, username: undefined }),
    })
  }

  async logRequest(data: Omit<FhirProxyEvent, 'id' | 'timestamp'>): Promise<void> {
    const event: FhirProxyEvent = { ...data, ...this.stamp() }
    await this.record(event)

    if (event.statusCode === 429) {
      logger.fhir.warn('FHIR proxy 429 rate limited', { server: event.serverName, path: event.resourcePath })
    } else if (event.statusCode >= 500) {
      logger.fhir.warn('FHIR proxy server error', {
        server: event.serverName,
        status: event.statusCode,
        path: event.resourcePath,
      })
    }
  }

  getRecentEvents(opts?: {
    limit?: number
    serverName?: string
    statusCode?: number
    since?: Date
  }): FhirProxyEvent[] {
    return this.selectEvents(
      opts,
      event => !opts?.serverName || event.serverName === opts.serverName,
      event => !opts?.statusCode || event.statusCode === opts.statusCode,
    )
  }

  /** Always fresh: the window moves on even when no request has come in. */
  getAnalytics(): FhirProxyAnalytics {
    return this.computeAnalytics(this.eventsInWindow())
  }

  protected computeAnalytics(recent: FhirProxyEvent[]): FhirProxyAnalytics {
    const requestsByStatus: Record<number, number> = {}
    for (const event of recent) {
      requestsByStatus[event.statusCode] = (requestsByStatus[event.statusCode] ?? 0) + 1
    }

    const successCount = recent.filter(isSuccess).length
    const durations = recent.map(event => event.responseTimeMs)
    const slowMs = config.fhir.slowResponseMs

    return {
      totalRequests: recent.length,
      successCount,
      errorCount: recent.filter(isError).length,
      rateLimitCount: recent.filter(isRateLimited).length,
      successRate: percent(successCount, recent.length),
      avgResponseTimeMs: average(durations, { round: true }),
      p95ResponseTimeMs: percentile(durations, 95),
      maxResponseTimeMs: durations.length > 0 ? Math.max(...durations) : 0,
      slowRequestCount: durations.filter(ms => ms > slowMs).length,
      slowResponseMs: slowMs,
      requestsByStatus,
      requestsByServer: countBy(recent, event => event.serverName),
      requestsByResource: countBy(recent, event => event.resourceType),
      recentErrors: recent.filter(isError).slice(0, 20),
      hourlyStats: bucketByHour(
        recent,
        () => ({ total: 0, success: 0, errors: 0, rateLimited: 0, durations: [] as number[] }),
        (bucket, event) => {
          bucket.total++
          bucket.durations.push(event.responseTimeMs)
          if (isSuccess(event)) bucket.success++
          if (isError(event)) bucket.errors++
          if (isRateLimited(event)) bucket.rateLimited++
        },
        HOUR_SUFFIX,
      ).map(({ hour, total, success, errors, rateLimited, durations: hourly }) => ({
        hour,
        total,
        success,
        errors,
        rateLimited,
        avgMs: average(hourly, { round: true }),
        p95Ms: percentile(hourly, 95),
      })),
    }
  }
}

export const fhirProxyMetricsLogger = tenantScoped(() => new FhirProxyMetricsLogger())
