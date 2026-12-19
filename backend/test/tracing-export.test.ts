// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { ExportResultCode, type ExportResult } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { AlwaysOnSampler, BatchSpanProcessor, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace'
import { mockLoggerModule } from './helpers/mock-logger'
import { applyEnv, overrideEnv } from './helpers/test-env'
import { TRACING_ENV } from './helpers/tracing'

mockLoggerModule()

/** A collector that accepts connections and never answers, so every export hangs until its timeout. */
let collectorConnections = 0
const blackhole = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open() { collectorConnections += 1 }, data() {} } })
afterAll(() => blackhole.stop(true))

const { CircuitSpanExporter, shutdownTracing, startTracing } = await import('../src/lib/tracing/provider')
const { tracingPlugin } = await import('../src/lib/tracing/server-span')

class FailingExporter implements SpanExporter {
  calls = 0
  export(_spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    this.calls += 1
    done({ code: ExportResultCode.FAILED })
  }
  async shutdown(): Promise<void> {}
}

function exportOnce(exporter: SpanExporter): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export([], resolve))
}

async function medianMs(app: { handle(request: Request): Promise<Response> }, runs: number): Promise<number> {
  const times: number[] = []
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    const res = await app.handle(new Request('http://localhost/probe'))
    expect(res.status).toBe(200)
    times.push(performance.now() - started)
    await Bun.sleep(1)
  }
  return times.sort((a, b) => a - b)[Math.floor(runs / 2)] ?? 0
}

describe('exporting to a collector', () => {
  it.serial('sends batched spans as OTLP JSON to the configured endpoint and flushes them at shutdown', async () => {
    const batches: Array<{ path: string; body: string }> = []
    const collector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        batches.push({ path: new URL(request.url).pathname, body: await request.text() })
        return Response.json({})
      },
    })
    const saved = overrideEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`, OTEL_TRACES_SAMPLER: 'always_on' })
    try {
      expect(startTracing()).toBe(true)
      await new Elysia().use(tracingPlugin()).get('/probe/:id', () => 'ok').handle(new Request('http://localhost/probe/42'))
      await shutdownTracing()
    } finally {
      applyEnv(saved)
      await collector.stop(true)
    }
    expect(batches.map((batch) => batch.path)).toEqual(['/v1/traces'])
    expect(batches[0]?.body).toContain('"proxy-smart-backend"')
    expect(batches[0]?.body).toContain('GET /probe/:id')
  })
})

describe('exporting when the collector is down', () => {
  it('stops calling a failing collector after three failures in a row', async () => {
    const inner = new FailingExporter()
    const exporter = new CircuitSpanExporter(inner)
    for (let i = 0; i < 5; i++) expect((await exportOnce(exporter)).code).toBe(ExportResultCode.FAILED)
    expect(inner.calls).toBe(3)
  })

  it.serial('serves requests at full speed while exports hang', async () => {
    const probe = () => new Elysia().use(tracingPlugin()).get('/probe', () => 'ok')
    const baseline = await medianMs(probe(), 200)

    const saved = overrideEnv(TRACING_ENV)
    const exporter = new OTLPTraceExporter({ url: `http://127.0.0.1:${blackhole.port}/v1/traces`, timeoutMillis: 2_000 })
    startTracing({
      sampler: new AlwaysOnSampler(),
      spanProcessors: [new BatchSpanProcessor({ exporter: new CircuitSpanExporter(exporter), scheduledDelayMillis: 1, maxExportBatchSize: 8, maxQueueSize: 64 })],
    })
    try {
      const withHangingExports = await medianMs(probe(), 200)
      expect(withHangingExports).toBeLessThan(baseline + 2)
      expect(collectorConnections).toBeGreaterThan(0)
    } finally {
      const started = performance.now()
      await shutdownTracing()
      expect(performance.now() - started).toBeLessThan(6_000)
      applyEnv(saved)
    }
  }, 20_000)
})
