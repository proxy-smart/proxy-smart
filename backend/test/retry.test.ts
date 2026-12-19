// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { backoffDelay, retryAsync } from '../src/lib/resilience/retry'

function failing(times: number, error: () => Error = () => new Error('transient')) {
  const state = { calls: 0 }
  const run = async (): Promise<string> => {
    state.calls += 1
    if (state.calls <= times) throw error()
    return 'done'
  }
  return { state, run }
}

describe('backoffDelay', () => {
  it('stays within [0, base * 2^n] and never above the cap', () => {
    for (let retry = 0; retry < 12; retry += 1) {
      const ceiling = Math.min(1_000, 50 * 2 ** retry)
      expect(backoffDelay(retry, 50, 1_000, () => 0)).toBe(0)
      expect(backoffDelay(retry, 50, 1_000, () => 0.999_999)).toBeLessThanOrEqual(ceiling)
      expect(backoffDelay(retry, 50, 1_000, () => 0.999_999)).toBeGreaterThanOrEqual(ceiling - 1)
      expect(backoffDelay(retry, 50, 1_000, () => 0.5)).toBe(Math.floor(ceiling / 2))
    }
  })
})

describe('retryAsync', () => {
  it('sleeps a jittered, capped, exponential delay between attempts', async () => {
    const { state, run } = failing(4)
    const waits: number[] = []
    const draws = [0.5, 0.25, 1 - 1e-9, 0.1]
    expect(await retryAsync(run, {
      attempts: 5,
      baseDelayMs: 100,
      maxDelayMs: 300,
      random: () => draws.shift() ?? 0,
      sleep: async (ms) => { waits.push(ms) },
    })).toBe('done')
    expect(state.calls).toBe(5)
    expect(waits).toEqual([50, 50, 299, 30])
  })

  it('never exceeds the attempt cap and rethrows the last error', async () => {
    let n = 0
    const { state, run } = failing(Infinity, () => new Error(`failure ${++n}`))
    await expect(retryAsync(run, { attempts: 4, sleep: async () => {}, random: () => 0 })).rejects.toThrow('failure 4')
    expect(state.calls).toBe(4)
  })

  it('does not retry an error the caller marks as final', async () => {
    const { state, run } = failing(Infinity, () => new TypeError('refused'))
    await expect(retryAsync(run, {
      attempts: 5,
      shouldRetry: (error) => !(error instanceof TypeError),
      sleep: async () => {},
    })).rejects.toThrow('refused')
    expect(state.calls).toBe(1)
  })

  it('tells the callback each attempt number and wait', async () => {
    const { run } = failing(2)
    const seen: Array<[number, number]> = []
    await retryAsync(run, {
      attempts: 3,
      baseDelayMs: 10,
      random: () => 0.5,
      sleep: async () => {},
      onRetry: (_error, attempt, delayMs) => { seen.push([attempt, delayMs]) },
    })
    expect(seen).toEqual([[1, 5], [2, 10]])
  })
})
