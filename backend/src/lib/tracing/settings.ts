// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { AlwaysOffSampler, AlwaysOnSampler, ParentBasedSampler, TraceIdRatioBasedSampler, type Sampler } from '@opentelemetry/sdk-trace'

export const DEFAULT_SERVICE_NAME = 'proxy-smart-backend'
export const DEFAULT_SAMPLE_RATIO = 0.1

export interface TracingSettings {
  serviceName: string
  sampler: Sampler
  samplerName: string
}

function ratio(raw: string | undefined): number {
  const value = Number(raw?.trim())
  return raw?.trim() && Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_SAMPLE_RATIO
}

const DEFAULT_SAMPLER = 'parentbased_traceidratio'
const parentBasedRatio = (arg: number): Sampler => new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(arg) })

const SAMPLERS = new Map<string, (arg: number) => Sampler>([
  ['always_on', () => new AlwaysOnSampler()],
  ['always_off', () => new AlwaysOffSampler()],
  ['traceidratio', (arg) => new TraceIdRatioBasedSampler(arg)],
  ['parentbased_always_on', () => new ParentBasedSampler({ root: new AlwaysOnSampler() })],
  ['parentbased_always_off', () => new ParentBasedSampler({ root: new AlwaysOffSampler() })],
  [DEFAULT_SAMPLER, parentBasedRatio],
])

/** Null unless an OTLP endpoint is configured: without one no SDK is started. */
export function tracingSettings(): TracingSettings | null {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  if (!endpoint) return null
  const wanted = process.env.OTEL_TRACES_SAMPLER?.trim().toLowerCase() ?? ''
  const build = SAMPLERS.get(wanted)
  return {
    serviceName: process.env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME,
    sampler: (build ?? parentBasedRatio)(ratio(process.env.OTEL_TRACES_SAMPLER_ARG)),
    samplerName: build ? wanted : DEFAULT_SAMPLER,
  }
}
