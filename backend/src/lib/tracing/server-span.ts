// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia } from 'elysia'
import { context, propagation, ROOT_CONTEXT, SpanKind, trace, type TextMapGetter, type Tracer } from '@opentelemetry/api'
import { markFailed, recordStatus, spanMethod } from './client-spans'
import { activeTracer } from './provider'

const headerGetter: TextMapGetter<Headers> = {
  get: (carrier, key) => carrier.get(key) ?? undefined,
  keys: (carrier) => [...carrier.keys()],
}

const FHIR_RESOURCE_TYPE = /^[A-Z][A-Za-z]{1,63}$/

/** Names the request's FHIR resource type on its server span; anything that is not a type name is left out. */
export function traceFhirResourceType(resourceType: string | undefined): void {
  if (resourceType && FHIR_RESOURCE_TYPE.test(resourceType)) trace.getActiveSpan()?.setAttribute('fhir.resource_type', resourceType)
}

async function serveTraced(tracer: Tracer, request: Request, handle: () => unknown): Promise<unknown> {
  const parent = propagation.extract(ROOT_CONTEXT, request.headers, headerGetter)
  const method = spanMethod(request.method)
  const scheme = new URL(request.url).protocol.replace(/:$/, '')
  const span = tracer.startSpan(method, { kind: SpanKind.SERVER, attributes: { 'http.request.method': method, 'url.scheme': scheme } }, parent)
  try {
    const response = await context.with(trace.setSpan(parent, span), handle)
    if (response instanceof Response) recordStatus(span, response.status)
    return response
  } catch (error) {
    markFailed(span, error)
    throw error
  } finally {
    span.end()
  }
}

/** A server span per request, continuing an incoming traceparent and named by the route template; an empty plugin while tracing is off. */
export function tracingPlugin() {
  const plugin = new Elysia({ name: 'tracing' })
  const tracer = activeTracer()
  if (!tracer) return plugin
  return plugin
    .wrap((handle, request) => (...args: unknown[]) => serveTraced(tracer, request, () => handle(...args)))
    .onTransform({ as: 'global' }, ({ request, route }) => {
      const span = trace.getActiveSpan()
      span?.setAttribute('http.route', route)
      span?.updateName(`${spanMethod(request.method)} ${route}`)
    })
}
