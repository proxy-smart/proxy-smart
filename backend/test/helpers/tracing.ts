// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll } from 'bun:test'
import { AlwaysOnSampler, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace'
import { shutdownTracing, startTracing } from '../../src/lib/tracing/provider'
import { applyEnv, overrideEnv, type TestEnv } from './test-env'

/** Enough to switch tracing on; the in-memory exporter replaces the OTLP one, so nothing is sent there. */
export const TRACING_ENV: TestEnv = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' }

/** Tracing on for the calling file, every span sampled and kept in memory. */
export function useInMemoryTracing(): InMemorySpanExporter {
  const exporter = new InMemorySpanExporter()
  let saved: TestEnv = {}
  beforeAll(() => {
    saved = overrideEnv(TRACING_ENV)
    startTracing({ spanProcessors: [new SimpleSpanProcessor({ exporter })], sampler: new AlwaysOnSampler() })
  })
  afterAll(async () => {
    await shutdownTracing()
    applyEnv(saved)
  })
  return exporter
}

export interface ReceivedRequest {
  path: string
  headers: Headers
}

/** A stand-in dependency on a free local port that records every request it receives. */
export function recordingServer(respond: (request: Request) => Response) {
  const received: ReceivedRequest[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      received.push({ path: new URL(request.url).pathname, headers: request.headers })
      return respond(request)
    },
  })
  afterAll(() => server.stop(true))
  return { received, origin: `http://127.0.0.1:${server.port}` }
}

/** The trace id a W3C traceparent header names. */
export function traceIdOf(traceparent: string | null): string | undefined {
  return traceparent?.split('-')[1]
}

/** Everything a span would export that could carry data: name, attributes, events, links and status. */
export function exportedText(spans: readonly ReadableSpan[]): string {
  return JSON.stringify(spans.map((span) => ({
    name: span.name,
    attributes: span.attributes,
    events: span.events,
    links: span.links,
    status: span.status,
  })))
}
