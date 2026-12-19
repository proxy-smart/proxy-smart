// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export interface RetryOptions {
  /** Total tries including the first; Infinity retries until success. */
  attempts?: number
  /** Ceiling of the first wait; each retry doubles it up to `maxDelayMs`. */
  baseDelayMs?: number
  maxDelayMs?: number
  /** Whether a failure is worth another try; `attempt` is the 1-based try that failed. Default: every failure. */
  shouldRetry?: (error: unknown, attempt: number) => boolean
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void
  sleep?: (ms: number) => Promise<void>
  /** A number in [0, 1); injectable so tests get fixed waits. */
  random?: () => number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Full jitter: a uniform wait in [0, min(cap, base * 2^retry)], so callers that failed together do not retry together. */
export function backoffDelay(retry: number, baseDelayMs: number, maxDelayMs: number, random: () => number = Math.random): number {
  return Math.floor(random() * Math.min(maxDelayMs, baseDelayMs * 2 ** retry))
}

/** Runs `fn` until it succeeds, a failure is not worth retrying, or the attempts run out; rethrows the last error. */
export async function retryAsync<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const {
    attempts = 3,
    baseDelayMs = 200,
    maxDelayMs = 30_000,
    shouldRetry = () => true,
    onRetry,
    sleep = defaultSleep,
    random = Math.random,
  } = options

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt)
    } catch (error: unknown) {
      if (attempt >= attempts || !shouldRetry(error, attempt)) throw error
      const delayMs = backoffDelay(attempt - 1, baseDelayMs, maxDelayMs, random)
      onRetry?.(error, attempt, delayMs)
      await sleep(delayMs)
    }
  }
}
