// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock, spyOn } from 'bun:test'
import { Elysia, type AnyElysia } from 'elysia'
import { SpanKind } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { mockAuthRouteModules } from './helpers/oauth-routes'
import { BASE_TEST_ENV, formRequest, useSuiteEnv } from './helpers/test-env'
import { exportedText, recordingServer, traceIdOf, useInMemoryTracing } from './helpers/tracing'

const PATIENT_ID = 'pat-4711-private'
const RESOURCE_ID = 'obs-0815-private'
const BEARER = 'tok-secret-patient-bearer'
const SEARCH_VALUE = 'mrn-99812-private'
const EXPORTED_ATTRIBUTES = new Set([
  'http.request.method', 'http.response.status_code', 'http.route', 'url.scheme', 'server.address', 'server.port',
  'error.type', 'fhir.resource_type', 'proxy_smart.dependency', 'proxy_smart.operation',
])
const INCOMING_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'

const dependency = recordingServer((request) => {
  const { pathname } = new URL(request.url)
  if (pathname.includes('/protocol/openid-connect/token')) return Response.json({ error: 'invalid_grant' }, { status: 401 })
  const body = pathname.endsWith(`/Observation/${RESOURCE_ID}`)
    ? { resourceType: 'Observation', id: RESOURCE_ID, subject: { reference: `Patient/${PATIENT_ID}` } }
    : { resourceType: 'Bundle', type: 'searchset', entry: [] }
  return Response.json(body, { headers: { 'content-type': 'application/fhir+json' } })
})
const UPSTREAM = `${dependency.origin}/fhir`

mockFhirServerStore({
  currentFhirServerStore: () => ({ getIsInitialized: () => true, getAllServers: () => [] }),
  publicServerName: () => 'FHIR Server',
  getServerInfoByName: async (name: string) => (name === 'hapi'
    ? { name: 'hapi', url: UPSTREAM, identifier: 'hapi', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } }
    : null),
})

mock.module('@/lib/auth', () => ({
  validateAdminToken: async () => { throw new Error('not an admin token') },
  validateToken: async () => ({ sub: 'u1', scope: 'openid patient/Observation.rs', patient: PATIENT_ID, aud: `${config.baseUrl}/${config.name}/hapi/R4` }),
}))
mockAuthRouteModules()

useSuiteEnv({
  ...BASE_TEST_ENV,
  KEYCLOAK_BASE_URL: dependency.origin,
  KEYCLOAK_PUBLIC_URL: dependency.origin,
  KEYCLOAK_ADMIN_CLIENT_ID: undefined,
  KEYCLOAK_ADMIN_CLIENT_SECRET: undefined,
  CONSENT_ENABLED: 'false',
})
const spans = useInMemoryTracing()

const { config } = await import('../src/config')
const { fhirRoutes } = await import('../src/routes/fhir')
const { authRoutes } = await import('../src/routes/auth')
const { tracingPlugin } = await import('../src/lib/tracing/server-span')
const { createLogger, LogLevel } = await import('../src/lib/logger')
const { tracedCall } = await import('../src/lib/tracing/client-spans')

function traced(routes: AnyElysia) {
  return new Elysia({ aot: true }).use(tracingPlugin()).use(routes)
}

function fhirGet(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return traced(fhirRoutes).handle(new Request(`http://localhost/${config.name}/hapi/R4/${path}`, {
    headers: { authorization: `Bearer ${BEARER}`, ...headers },
  }))
}

function serverSpanOf(found: readonly ReadableSpan[]): ReadableSpan {
  const server = found.find((span) => span.kind === SpanKind.SERVER)
  if (!server) throw new Error('no server span')
  return server
}

function childrenOf(parent: ReadableSpan, found: readonly ReadableSpan[]): ReadableSpan[] {
  return found.filter((span) => span.parentSpanContext?.spanId === parent.spanContext().spanId)
}

describe('tracing a proxied request', () => {
  it.serial('gives a FHIR request a server span and its upstream call a child client span whose traceparent reaches the server', async () => {
    spans.reset()
    dependency.received.length = 0
    const res = await fhirGet(`Observation?code=${SEARCH_VALUE}`)
    expect(res.status).toBe(200)

    const server = serverSpanOf(spans.getFinishedSpans())
    expect(server.attributes['http.request.method']).toBe('GET')
    expect(server.attributes['http.response.status_code']).toBe(200)
    expect(server.attributes['http.route']).toBe(`/${config.name}/:server_name/:fhir_version/*`)
    expect(server.name).toBe(`GET /${config.name}/:server_name/:fhir_version/*`)
    expect(server.attributes['fhir.resource_type']).toBe('Observation')

    const upstream = dependency.received.find((request) => request.path.endsWith('/Observation'))
    const traceparent = upstream?.headers.get('traceparent') ?? null
    expect(traceIdOf(traceparent)).toBe(server.spanContext().traceId)
    const client = childrenOf(server, spans.getFinishedSpans()).find((span) => traceparent?.includes(span.spanContext().spanId))
    expect(client?.kind).toBe(SpanKind.CLIENT)
    expect(client?.name).toBe('GET upstream')
    expect(client?.attributes['server.address']).toBe('127.0.0.1')
    expect(client?.attributes['http.response.status_code']).toBe(200)
  })

  it.serial('continues the trace a caller started', async () => {
    spans.reset()
    await fhirGet('Observation?code=x', { traceparent: `00-${INCOMING_TRACE_ID}-00f067aa0ba902b7-01` })
    const server = serverSpanOf(spans.getFinishedSpans())
    expect(server.spanContext().traceId).toBe(INCOMING_TRACE_ID)
    expect(server.parentSpanContext?.spanId).toBe('00f067aa0ba902b7')
  })

  it.serial('traces the Keycloak call behind the token endpoint and hands Keycloak the trace', async () => {
    spans.reset()
    dependency.received.length = 0
    const res = await traced(authRoutes).handle(formRequest('/auth/token', { grant_type: 'password', client_id: 'app', username: 'u', password: 'p' }))
    expect(res.status).toBeGreaterThanOrEqual(400)

    const server = serverSpanOf(spans.getFinishedSpans())
    expect(server.attributes['http.route']).toBe('/auth/token')
    const keycloak = spans.getFinishedSpans().find((span) => span.attributes['proxy_smart.dependency'] === 'keycloak')
    expect(keycloak?.kind).toBe(SpanKind.CLIENT)
    expect(keycloak?.spanContext().traceId).toBe(server.spanContext().traceId)

    const tokenCall = dependency.received.find((request) => request.path.endsWith('/protocol/openid-connect/token'))
    expect(traceIdOf(tokenCall?.headers.get('traceparent') ?? null)).toBe(server.spanContext().traceId)
  })

  it.serial('times Keycloak admin client calls, which do their own HTTP, and leaves synchronous results synchronous', async () => {
    spans.reset()
    expect(await tracedCall('keycloak-admin', 'users.find', async () => ['u1'])).toEqual(['u1'])
    expect(tracedCall('keycloak-admin', 'users.setConfig', () => 'sync')).toBe('sync')
    expect(spans.getFinishedSpans().map((span) => span.name)).toEqual(['keycloak-admin users.find', 'keycloak-admin users.setConfig'])
  })

  it.serial('keeps tokens, identifiers, queries and resource ids out of every span', async () => {
    spans.reset()
    await fhirGet(`Observation?subject=Patient/${PATIENT_ID}&identifier=${SEARCH_VALUE}`)
    await fhirGet(`Observation/${RESOURCE_ID}`)
    await traced(authRoutes).handle(formRequest('/auth/token', { grant_type: 'password', client_id: 'app', username: 'u', password: BEARER }))

    const found = spans.getFinishedSpans()
    expect(found.length).toBeGreaterThanOrEqual(6)
    const text = exportedText(found)
    for (const secret of [PATIENT_ID, RESOURCE_ID, BEARER, SEARCH_VALUE, 'Bearer', 'authorization', '?', '/fhir/']) {
      expect(text).not.toContain(secret)
    }
    const keys = new Set(found.flatMap((span) => Object.keys(span.attributes)))
    expect([...keys].filter((key) => !EXPORTED_ATTRIBUTES.has(key))).toEqual([])
  })

  it.serial('names the trace on every log line written inside a traced request', async () => {
    const lines: string[] = []
    const log = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line) })
    try {
      const app = traced(new Elysia().get('/probe', () => {
        createLogger({ format: 'json', level: LogLevel.INFO, categories: {} }).info('server', 'inside')
        return 'ok'
      }))
      await app.handle(new Request('http://localhost/probe'))
    } finally {
      log.mockRestore()
    }
    const entry: unknown = JSON.parse(lines[0] ?? '{}')
    const server = serverSpanOf(spans.getFinishedSpans().filter((span) => span.attributes['http.route'] === '/probe'))
    expect(entry).toMatchObject({ message: 'inside', traceId: server.spanContext().traceId })
  })
})
