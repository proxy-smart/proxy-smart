// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { context, trace } from '@opentelemetry/api'
import { mockLoggerModule } from './helpers/mock-logger'
import { BASE_TEST_ENV, useSuiteEnv } from './helpers/test-env'
import { recordingServer } from './helpers/tracing'

mockLoggerModule()

const dependency = recordingServer(() => Response.json({ resourceType: 'Bundle' }))

useSuiteEnv({ ...BASE_TEST_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined })

const { activeTracer, startTracing } = await import('../src/lib/tracing/provider')
const { tracingSettings } = await import('../src/lib/tracing/settings')
const { tracingPlugin } = await import('../src/lib/tracing/server-span')
const { upstreamFetch } = await import('../src/lib/upstream-fetch')
const { keycloakFetch } = await import('../src/lib/keycloak-fetch')
const { activeTraceIds } = await import('../src/lib/tracing/active-trace')

describe('tracing without an OTLP endpoint', () => {
  it.serial('starts nothing: no settings, no tracer, no recording spans, no trace ids for logs', () => {
    expect(tracingSettings()).toBeNull()
    expect(startTracing()).toBe(false)
    expect(activeTracer()).toBeNull()
    expect(trace.getTracer('probe').startSpan('probe').isRecording()).toBe(false)
    expect(trace.getSpanContext(context.active())).toBeUndefined()
    expect(activeTraceIds()).toBeUndefined()
  })

  it.serial('adds no hook to the app and no span to a request', async () => {
    expect(tracingPlugin().event.transform ?? []).toHaveLength(0)
    let active: unknown = 'unset'
    const app = new Elysia().use(tracingPlugin()).get('/probe', () => {
      active = trace.getActiveSpan()
      return 'ok'
    })
    await app.handle(new Request('http://localhost/probe', { headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' } }))
    expect(active).toBeUndefined()
  })

  it.serial('sends upstream and Keycloak calls without a traceparent', async () => {
    dependency.received.length = 0
    const app = new Elysia().use(tracingPlugin()).get('/probe', async () => {
      await upstreamFetch(`${dependency.origin}/fhir/Patient`)
      await keycloakFetch(`${dependency.origin}/realms/x/.well-known/openid-configuration`)
      return 'ok'
    })
    expect((await app.handle(new Request('http://localhost/probe'))).status).toBe(200)
    expect(dependency.received).toHaveLength(2)
    for (const request of dependency.received) {
      expect(request.headers.get('traceparent')).toBeNull()
      expect(request.headers.get('tracestate')).toBeNull()
    }
  })
})

describe('tracing settings', () => {
  it.serial('turns on with either OTLP endpoint and defaults to a parent-based 10% sample of proxy-smart-backend', () => {
    for (const name of ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']) {
      process.env[name] = 'http://collector:4318'
      const settings = tracingSettings()
      delete process.env[name]
      expect(settings?.serviceName).toBe('proxy-smart-backend')
      expect(settings?.samplerName).toBe('parentbased_traceidratio')
      expect(settings?.sampler.toString()).toContain('0.1')
    }
  })

  it.serial('honours OTEL_SERVICE_NAME and the standard samplers, and ignores one it does not know', () => {
    const cases: Array<[string | undefined, string | undefined, string, string]> = [
      ['always_on', undefined, 'always_on', 'AlwaysOnSampler'],
      ['parentbased_always_off', undefined, 'parentbased_always_off', 'AlwaysOffSampler'],
      ['TraceIdRatio', '0.25', 'traceidratio', '0.25'],
      ['parentbased_traceidratio', '7', 'parentbased_traceidratio', '0.1'],
      ['jaeger_remote', undefined, 'parentbased_traceidratio', '0.1'],
    ]
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318'
    process.env.OTEL_SERVICE_NAME = 'proxy-smart-beta'
    try {
      for (const [sampler, arg, name, described] of cases) {
        process.env.OTEL_TRACES_SAMPLER = sampler
        if (arg === undefined) delete process.env.OTEL_TRACES_SAMPLER_ARG
        else process.env.OTEL_TRACES_SAMPLER_ARG = arg
        const settings = tracingSettings()
        expect(settings?.serviceName).toBe('proxy-smart-beta')
        expect(settings?.samplerName).toBe(name)
        expect(settings?.sampler.toString()).toContain(described)
      }
    } finally {
      for (const key of ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_SERVICE_NAME', 'OTEL_TRACES_SAMPLER', 'OTEL_TRACES_SAMPLER_ARG']) delete process.env[key]
    }
  })
})
