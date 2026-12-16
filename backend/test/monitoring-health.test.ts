// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { join } from 'path'
import { tmpdir } from 'os'
import { Value } from '@sinclair/typebox/value'
import type { FHIRServerInfo } from '../src/lib/fhir-server-store'
import { FhirHealthLogger } from '../src/lib/fhir-health-logger'
import { OAuthMetricsLogger, type OAuthFlowEvent } from '../src/lib/oauth-metrics-logger'
import { FhirProxyMetricsLogger, type FhirProxyEvent } from '../src/lib/fhir-proxy-metrics-logger'
import { percentile } from '../src/lib/events/aggregate'
import { config } from '../src/config'
import { FhirProxyEventSchema, MonitoringHealthResponse } from '../src/schemas/monitoring'
import { randomSuffix, withDisposableDir } from './helpers/jsonl-log'

const scratch = (name: string) => join(tmpdir(), `${name}-${randomSuffix()}`)

type FlowInput = Omit<OAuthFlowEvent, 'id' | 'timestamp'>

function flow(overrides: Partial<FlowInput> = {}): FlowInput {
  return {
    type: 'token', status: 'success', clientId: 'app', scopes: ['openid'], grantType: 'client_credentials',
    responseTime: 100, ipAddress: '10.0.0.1', userAgent: 'test', tokenType: 'Bearer', expiresIn: 300, ...overrides,
  }
}

async function withOAuthLogger(run: (logger: OAuthMetricsLogger) => Promise<void>): Promise<void> {
  await withDisposableDir(scratch('oauth-health'), async (dir) => {
    const logger = new OAuthMetricsLogger(dir)
    await logger.initialize()
    await run(logger)
  })
}

describe('OAuth health', () => {
  it.serial('counts successes exactly and calls a quiet, working token endpoint healthy', async () => {
    await withOAuthLogger(async (logger) => {
      for (let i = 0; i < 12; i++) await logger.logEvent(flow())
      await logger.logEvent(flow({ status: 'error', errorCode: 'invalid_client' }))
      const analytics = logger.getAnalytics()
      expect(analytics?.totalFlows).toBe(13)
      expect(analytics?.successfulFlows).toBe(12)

      const health = logger.healthSnapshot()
      expect(Value.Check(MonitoringHealthResponse, health)).toBe(true)
      expect(health.oauthServer.status).toBe('healthy')
      expect(health.alerts).toEqual([])
    })
  })

  it.serial('turns degraded, then unhealthy, as requests fail, and says how many', async () => {
    await withOAuthLogger(async (logger) => {
      for (let i = 0; i < 8; i++) await logger.logEvent(flow())
      for (let i = 0; i < 2; i++) await logger.logEvent(flow({ status: 'error' }))
      expect(logger.healthSnapshot().oauthServer.status).toBe('degraded')

      for (let i = 0; i < 10; i++) await logger.logEvent(flow({ status: 'error' }))
      const health = logger.healthSnapshot()
      expect(health.oauthServer.status).toBe('unhealthy')
      expect(health.network.status).toBe('unhealthy')
      expect(health.alerts[0]).toEqual({ type: 'error', message: '60% of the last 20 OAuth requests failed' })
    })
  })

  it.serial('does not count a refresh of an ended session against the token endpoint, but still counts other refused grants', async () => {
    await withOAuthLogger(async (logger) => {
      const endedSession = flow({ status: 'error', grantType: 'refresh_token', errorCode: 'invalid_grant' })
      for (let i = 0; i < 10; i++) await logger.logEvent(flow())
      for (let i = 0; i < 5; i++) await logger.logEvent(endedSession)
      const health = logger.healthSnapshot()
      expect(health.oauthServer.status).toBe('healthy')
      expect(health.network.errorRate).toBe(0)
      expect(logger.getAnalytics()?.errorsByType).toEqual({ invalid_grant: 5 })

      for (let i = 0; i < 2; i++) await logger.logEvent(flow({ status: 'error', grantType: 'authorization_code', errorCode: 'invalid_grant' }))
      expect(logger.healthSnapshot().alerts[0]).toEqual({ type: 'warning', message: '17% of the last 12 OAuth requests failed' })
    })
  })

  it.serial('does not judge a handful of requests', async () => {
    await withOAuthLogger(async (logger) => {
      await logger.logEvent(flow({ status: 'error' }))
      await logger.logEvent(flow({ responseTime: 5000 }))
      expect(logger.healthSnapshot().oauthServer.status).toBe('healthy')
    })
  })

  it.serial('counts only tokens that have not expired as active', async () => {
    await withOAuthLogger(async (logger) => {
      await logger.logEvent(flow({ expiresIn: 300 }))
      await logger.logEvent(flow({ expiresIn: 0 }))
      await logger.logEvent(flow({ status: 'error' }))
      await logger.logEvent(flow({ type: 'authorize' }))
      expect(logger.getAnalytics()?.activeTokens).toBe(1)
    })
  })
})

describe('FHIR health checks', () => {
  const server: FHIRServerInfo = {
    name: 'HAPI', url: 'https://hapi.test/fhir', identifier: 'hapi-fhir-server',
    metadata: { fhirVersion: 'R4', serverName: 'HAPI FHIR Server', supported: true }, lastUpdated: 0,
  }
  const capability = (fhirVersion: string) => new Response(JSON.stringify({ resourceType: 'CapabilityStatement', fhirVersion }), { status: 200 })

  async function sweepWith(answer: () => Promise<Response>, slowResponseMs = 60_000) {
    let fetches = 0
    return withDisposableDir(scratch('fhir-health'), async (dir) => {
      const health = new FhirHealthLogger({
        logDir: dir,
        servers: async () => [server],
        fetch: () => { fetches++; return answer() },
        slowResponseMs,
      })
      await health.initialize()
      await health.sweep()
      await health.sweep()
      return { checks: health.getRecentChecks(), summary: health.getSummaries()[0], fetches }
    })
  }

  it.serial('asks the server every time instead of reading cached metadata', async () => {
    const { checks, fetches } = await sweepWith(async () => capability('4.0.1'))
    expect(fetches).toBe(2)
    expect(checks.map((c) => c.status)).toEqual(['healthy', 'healthy'])
    expect(checks[0]).toMatchObject({ serverName: 'hapi-fhir-server', serverUrl: 'https://hapi.test/fhir', fhirVersion: 'R4' })
  })

  it.serial('reports a server that does not answer as unhealthy, under the same name', async () => {
    const { checks } = await sweepWith(async () => { throw new Error('ECONNRESET: The socket connection was closed') })
    expect(checks[0]).toMatchObject({ status: 'unhealthy', serverName: 'hapi-fhir-server', error: 'ECONNRESET: The socket connection was closed' })
  })

  it.serial('reports an error status as unhealthy, and a server it cannot use as degraded', async () => {
    expect((await sweepWith(async () => new Response('down', { status: 503 }))).checks[0]).toMatchObject({ status: 'unhealthy', error: 'HTTP 503 from /metadata' })
    expect((await sweepWith(async () => new Response('{}', { status: 200 }))).checks[0]?.status).toBe('degraded')
    expect((await sweepWith(async () => capability('1.0.2'))).checks[0]).toMatchObject({ status: 'degraded', fhirVersion: 'DSTU2' })
  })

  it.serial('calls a server that answers correctly but slowly degraded, and still counts it as up', async () => {
    const slowly = () => new Promise<Response>((resolve) => setTimeout(() => resolve(capability('4.0.1')), 40))
    const { checks, summary } = await sweepWith(slowly, 10)
    expect(checks[0]?.status).toBe('degraded')
    expect(checks[0]?.error).toMatch(/^Answered \/metadata in \d+ ms, slower than the 10 ms limit$/)
    expect(summary).toMatchObject({ currentStatus: 'degraded', uptimePercent: 100, checksHealthy: 0, checksSlow: 2 })
    expect(summary?.p95ResponseTimeMs).toBeGreaterThanOrEqual(40)
  })

  it.serial('does not call a fast answer slow', async () => {
    const { checks, summary } = await sweepWith(async () => capability('4.0.1'), 5_000)
    expect(checks.map((c) => c.status)).toEqual(['healthy', 'healthy'])
    expect(summary?.checksSlow).toBe(0)
  })

  it.serial('stops reporting uptime for a server once it is removed', async () => {
    const other: FHIRServerInfo = { ...server, name: 'Other', url: 'https://other.test/fhir', identifier: 'other-server' }
    let registered = [server, other]
    await withDisposableDir(scratch('fhir-health'), async (dir) => {
      const health = new FhirHealthLogger({ logDir: dir, servers: async () => registered, fetch: async () => capability('4.0.1') })
      await health.initialize()
      await health.sweep()
      expect(health.getSummaries().map((s) => s.serverName).sort()).toEqual(['hapi-fhir-server', 'other-server'])
      registered = [server]
      await health.sweep()
      expect(health.getSummaries().map((s) => s.serverName)).toEqual(['hapi-fhir-server'])
      registered = []
      await health.sweep()
      expect(health.getSummaries()).toEqual([])
    })
  })
})

describe('percentile', () => {
  it.serial('takes the nearest rank, so one slow value in twenty is what the 95th sees', () => {
    const values = [...Array.from({ length: 19 }, () => 100), 900]
    expect(percentile(values, 95)).toBe(100)
    expect(percentile([...values, 900], 95)).toBe(900)
    expect(percentile([], 95)).toBe(0)
    expect(percentile([7], 50)).toBe(7)
  })
})

describe('FHIR proxy request speed', () => {
  function request(responseTimeMs: number): Omit<FhirProxyEvent, 'id' | 'timestamp'> {
    return { serverName: 'hapi-fhir-server', method: 'GET', resourcePath: 'Patient/1', resourceType: 'Patient', statusCode: 200, responseTimeMs }
  }

  it.serial('reports the 95th percentile, the slowest request and how many were slow, overall and per hour', async () => {
    await withDisposableDir(scratch('fhir-proxy-speed'), async (dir) => {
      const metrics = new FhirProxyMetricsLogger(dir)
      await metrics.initialize()
      const slow = config.fhir.slowResponseMs + 1
      for (let i = 0; i < 19; i++) await metrics.logRequest(request(50))
      await metrics.logRequest(request(slow))
      await metrics.logRequest(request(slow))

      const analytics = metrics.getAnalytics()
      expect(analytics).toMatchObject({ p95ResponseTimeMs: slow, maxResponseTimeMs: slow, slowRequestCount: 2, slowResponseMs: config.fhir.slowResponseMs })
      expect(analytics.hourlyStats[analytics.hourlyStats.length - 1]?.p95Ms).toBe(slow)
    })
  })
})

describe('FHIR proxy events', () => {
  it.serial('the API schema carries what the proxy records, actor chain and organization included', () => {
    const event = {
      id: 'fhir-px-1', timestamp: new Date().toISOString(), serverName: 'hapi-fhir-server', method: 'GET',
      resourcePath: 'Patient/1', resourceType: 'Patient', statusCode: 200, responseTimeMs: 12,
      clientId: 'scribe', actorChain: ['scribe', 'aihr-portal'], organizationId: 'org-1',
    }
    expect(Value.Check(FhirProxyEventSchema, event)).toBe(true)
    expect(Value.Clean(FhirProxyEventSchema, structuredClone(event))).toEqual(event)
  })
})
