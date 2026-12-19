// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { context, isSpanContextValid, propagation, trace, type Tracer } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { ExportResultCode, W3CTraceContextPropagator, type ExportResult } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, TracerProvider, type ReadableSpan, type Sampler, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace'
import { config } from '@/config'
import { logger } from '../logger'
import { CircuitBreaker } from '../resilience/circuit-breaker'
import { setTraceIdSource, type TraceIds } from './active-trace'
import { tracingSettings } from './settings'

const EXPORT_FAILURES_BEFORE_DROPPING = 3
const EXPORT_COOLDOWN_MS = 30_000
const SHUTDOWN_FLUSH_MS = 5_000

let provider: TracerProvider | null = null
let tracer: Tracer | null = null

/** The tracer while tracing runs; null means every instrumented seam passes straight through. */
export function activeTracer(): Tracer | null {
  return tracer
}

/** Once the collector failed EXPORT_FAILURES_BEFORE_DROPPING times in a row, batches are dropped without a request until one probe succeeds. */
export class CircuitSpanExporter implements SpanExporter {
  constructor(
    private readonly inner: SpanExporter,
    private readonly circuit = new CircuitBreaker({ threshold: EXPORT_FAILURES_BEFORE_DROPPING, cooldownMs: EXPORT_COOLDOWN_MS }),
  ) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    if (!this.circuit.allow()) {
      done({ code: ExportResultCode.FAILED })
      return
    }
    this.inner.export(spans, (result) => {
      const wasOpen = this.circuit.isOpen
      if (result.code === ExportResultCode.SUCCESS) {
        this.circuit.succeeded()
        if (wasOpen) logger.server.info('Trace export recovered')
      } else {
        this.circuit.failed()
        if (!wasOpen && this.circuit.isOpen) {
          logger.server.warn('Trace export is failing; spans are dropped until the collector answers', { retryAfterSeconds: this.circuit.retryAfterSeconds() })
        }
      }
      done(result)
    })
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown()
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve()
  }
}

function otlpProcessor(): SpanProcessor {
  return new BatchSpanProcessor({ exporter: new CircuitSpanExporter(new OTLPTraceExporter()), maxQueueSize: 2048, maxExportBatchSize: 512 })
}

function currentTraceIds(): TraceIds | undefined {
  const span = trace.getSpanContext(context.active())
  return span && isSpanContextValid(span) ? { traceId: span.traceId, spanId: span.spanId } : undefined
}

export interface TracingOverrides {
  spanProcessors?: SpanProcessor[]
  sampler?: Sampler
}

/** Starts tracing when an OTLP endpoint is configured; returns whether it runs. */
export function startTracing(overrides: TracingOverrides = {}): boolean {
  if (provider) return true
  const settings = tracingSettings()
  if (!settings) return false
  provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': settings.serviceName, 'service.version': config.version }),
    sampler: overrides.sampler ?? settings.sampler,
    spanProcessors: overrides.spanProcessors ?? [otlpProcessor()],
  })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(provider)
  tracer = provider.getTracer(settings.serviceName, config.version)
  setTraceIdSource(currentTraceIds)
  logger.server.info('Tracing enabled', { serviceName: settings.serviceName, sampler: settings.samplerName })
  return true
}

/** Flushes what is queued, bounded so a dead collector cannot hold up shutdown, and returns every seam to pass-through. */
export async function shutdownTracing(): Promise<void> {
  const running = provider
  if (!running) return
  provider = null
  tracer = null
  setTraceIdSource(null)
  const deadline = new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_MS).unref())
  await Promise.race([running.shutdown().catch(() => undefined), deadline])
  trace.disable()
  context.disable()
  propagation.disable()
}
