// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it } from 'bun:test'
import { useSuiteEnv } from './helpers/test-env'
import { openUpstreamCircuits, upstreamFetch, UpstreamUnavailableError } from '../src/lib/upstream-fetch'

const COOLDOWN_MS = 400
useSuiteEnv({ FHIR_UPSTREAM_TIMEOUT_MS: '50', UPSTREAM_CIRCUIT_FAILURES: '3', UPSTREAM_CIRCUIT_COOLDOWN_MS: String(COOLDOWN_MS) })

let hits = 0
const hanging = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: () => {
    hits += 1
    return new Promise<Response>(() => {})
  },
})
const origin = `http://127.0.0.1:${hanging.port}`
afterAll(() => hanging.stop(true))

const outcome = (url: string) => upstreamFetch(url).then(() => null, (error: unknown) => error)

describe('per-origin upstream circuit breaker', () => {
  it.serial('rejects at once without calling the upstream after the threshold of timeouts', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect(await outcome(`${origin}/Patient/${i}`)).not.toBeInstanceOf(UpstreamUnavailableError)
    }
    expect(hits).toBe(3)

    const started = performance.now()
    const refused = await outcome(`${origin}/Patient/4`)
    expect(performance.now() - started).toBeLessThan(50)
    expect(refused).toBeInstanceOf(UpstreamUnavailableError)
    expect(refused instanceof UpstreamUnavailableError && refused.retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(hits).toBe(3)
    expect(openUpstreamCircuits().map((circuit) => circuit.origin)).toContain(origin)
  })

  it.serial('lets exactly one probe through after the cooldown', async () => {
    await Bun.sleep(COOLDOWN_MS + 20)
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => outcome(`${origin}/Observation/${i}`)))
    expect(hits).toBe(4)
    expect(results.filter((result) => result instanceof UpstreamUnavailableError)).toHaveLength(4)
  })
})
