// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { context, propagation, SpanKind, SpanStatusCode, type Attributes, type Span, type TextMapSetter } from '@opentelemetry/api'
import { activeTracer } from './provider'

/** What a client span calls; low cardinality, never a URL. */
export type Dependency = 'upstream' | 'keycloak' | 'keycloak-admin'

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'])

/** The method as span names and attributes carry it: anything unknown becomes _OTHER, so a caller cannot mint names. */
export function spanMethod(method: string | undefined): string {
  const upper = (method ?? 'GET').toUpperCase()
  return KNOWN_METHODS.has(upper) ? upper : '_OTHER'
}

const headerSetter: TextMapSetter<Headers> = {
  set: (carrier, key, value) => carrier.set(key, value),
}

/** Scheme, host and port only: paths carry resource ids and queries carry search parameters. */
function peerAttributes(url: string | URL): Attributes {
  const target = new URL(url)
  const scheme = target.protocol.replace(/:$/, '')
  return {
    'url.scheme': scheme,
    'server.address': target.hostname,
    'server.port': Number(target.port) || (scheme === 'https' ? 443 : 80),
  }
}

/** Marks a span failed; an error contributes only its class name, never its message. */
export function markFailed(span: Span, error: unknown): void {
  span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown')
  span.setStatus({ code: SpanStatusCode.ERROR })
}

/** Records an HTTP status; a 5xx marks the span failed. */
export function recordStatus(span: Span, status: number): void {
  span.setAttribute('http.response.status_code', status)
  if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
}

/** Ends the span with the outcome. */
export async function settleSpan<T>(span: Span, pending: Promise<T>, statusOf?: (value: T) => number): Promise<T> {
  try {
    const value = await pending
    if (statusOf) recordStatus(span, statusOf(value))
    return value
  } catch (error) {
    markFailed(span, error)
    throw error
  } finally {
    span.end()
  }
}

/** An outbound HTTP call as a client span, carrying traceparent to the dependency; a plain call while tracing is off. */
export function tracedFetch(
  dependency: Dependency,
  url: string | URL,
  init: RequestInit,
  send: (init: RequestInit) => Promise<Response>,
): Promise<Response> {
  const tracer = activeTracer()
  if (!tracer) return send(init)
  const method = spanMethod(init.method)
  const attributes = { 'http.request.method': method, 'proxy_smart.dependency': dependency, ...peerAttributes(url) }
  return tracer.startActiveSpan(`${method} ${dependency}`, { kind: SpanKind.CLIENT, attributes }, (span) => {
    const headers = new Headers(init.headers)
    propagation.inject(context.active(), headers, headerSetter)
    return settleSpan(span, send({ ...init, headers }), (response) => response.status)
  })
}

/** Settles a span over whatever a call returned: a promise when it resolves, anything else at once. */
export function settleResult(span: Span, result: unknown): unknown {
  if (result instanceof Promise) return settleSpan(span, result)
  span.end()
  return result
}

/** A call into a dependency whose client library does its own HTTP, so only its duration and outcome are traced. */
export function tracedCall(dependency: Dependency, operation: string, call: () => unknown): unknown {
  const tracer = activeTracer()
  if (!tracer) return call()
  const attributes = { 'proxy_smart.dependency': dependency, 'proxy_smart.operation': operation }
  return tracer.startActiveSpan(`${dependency} ${operation}`, { kind: SpanKind.CLIENT, attributes }, (span) => settleResult(span, call()))
}
