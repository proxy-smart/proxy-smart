// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { SpanKind, type Span } from '@opentelemetry/api'
import { markFailed, settleResult } from './client-spans'
import { activeTracer } from './provider'

export interface StatementSummary {
  operation: string
  collection?: string
}

const KEYWORD = /^[A-Za-z]{1,16}\b/
const TARGET_TABLE = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?)\s+((?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*)\b/i

function afterLeadingComments(text: string): string | undefined {
  let at = 0
  for (;;) {
    while (at < text.length && /\s/.test(text.charAt(at))) at++
    const close = text.startsWith('--', at) ? ['\n', 1] as const : text.startsWith('/*', at) ? ['*/', 2] as const : undefined
    if (!close) return text.slice(at)
    const end = text.indexOf(close[0], at + 2)
    if (end < 0) return undefined
    at = end + close[1]
  }
}

/** The statement's verb and first table, read from the SQL text; the text itself and its parameters never reach a span. */
export function statementSummary(text: string): StatementSummary {
  const body = afterLeadingComments(text)
  const operation = (body === undefined ? undefined : KEYWORD.exec(body)?.[0]?.toUpperCase()) ?? 'QUERY'
  const collection = TARGET_TABLE.exec(text)?.[1]?.toLowerCase()
  return collection ? { operation, collection } : { operation }
}

function sqlText(first: unknown): string | undefined {
  if (typeof first === 'string') return first
  if (first !== null && typeof first === 'object' && 'text' in first && typeof first.text === 'string') return first.text
  return undefined
}

interface QueryClient {
  query: (...args: never[]) => unknown
}

interface ClientSource {
  on(event: 'connect', listener: (client: QueryClient) => void): unknown
}

function endWithCallback(span: Span, callback: (...results: unknown[]) => unknown): (...results: unknown[]) => unknown {
  return (...results: unknown[]) => {
    const [error] = results
    if (error) markFailed(span, error)
    span.end()
    return callback(...results)
  }
}

function tracedQuery(client: QueryClient, query: QueryClient['query'], args: unknown[]): unknown {
  const tracer = activeTracer()
  const text = sqlText(args[0])
  if (!tracer || text === undefined) return Reflect.apply(query, client, args)
  const { operation, collection } = statementSummary(text)
  const attributes = { 'db.system.name': 'postgresql', 'db.operation.name': operation, ...(collection ? { 'db.collection.name': collection } : {}) }
  return tracer.startActiveSpan(collection ? `${operation} ${collection}` : operation, { kind: SpanKind.CLIENT, attributes }, (span) => {
    const last = args.length - 1
    const callback = args[last]
    if (typeof callback === 'function') {
      const pending: unknown = Reflect.apply(query, client, [...args.slice(0, last), endWithCallback(span, (...results) => Reflect.apply(callback, undefined, results))])
      return pending
    }
    return settleResult(span, Reflect.apply(query, client, args))
  })
}

/** A span per statement on every connection the pool opens; nothing is attached while tracing is off. */
export function traceQueries(pool: ClientSource): void {
  if (!activeTracer()) return
  pool.on('connect', (client) => {
    const query = client.query
    Object.defineProperty(client, 'query', {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) => tracedQuery(client, query, args),
    })
  })
}
