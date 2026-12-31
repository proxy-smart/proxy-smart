// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { logger } from './logger'
import { retryAsync } from './resilience/retry'
import { isRecord } from './type-guards'
import type { UpstreamFetch } from './upstream-fetch'

export interface UpstreamQueryContext {
  serverName: string
  authHeader: string
  upstreamFetch: UpstreamFetch
}

/** Headers for an access-control search: no-cache stops the server answering from search results it cached before a write. */
function accessLookupHeaders(authHeader: string): Record<string, string> {
  return { Accept: 'application/fhir+json', 'Cache-Control': 'no-cache', ...(authHeader && { Authorization: authHeader }) }
}

/** Answers worth asking again: throttling, a gateway, and HealthLake whose identity provider did not answer in time (424). */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([424, 429, 502, 503, 504])
const LOOKUP_ATTEMPTS = 4

class TransientAnswer extends Error {
  constructor(readonly response: Response) {
    super(`Upstream answered ${response.status}`)
  }
}

/** Asks an access-control question, again after a transient failure: a lookup that fails withholds the records it decides on. */
export async function accessLookup(fetchUpstream: UpstreamFetch, url: string, authHeader: string): Promise<Response> {
  try {
    return await retryAsync(async (attempt) => {
      const response = await fetchUpstream(url, { method: 'GET', headers: accessLookupHeaders(authHeader) })
      if (!TRANSIENT_STATUSES.has(response.status)) return response
      if (attempt < LOOKUP_ATTEMPTS) await response.body?.cancel()
      throw new TransientAnswer(response)
    }, { attempts: LOOKUP_ATTEMPTS, baseDelayMs: 250, maxDelayMs: 1_000, shouldRetry: (error) => error instanceof TransientAnswer })
  } catch (error) {
    if (error instanceof TransientAnswer) return error.response
    throw error
  }
}

/** An access-control lookup on the upstream server; null on any failure, so callers fail closed. */
export async function upstreamFhirQuery(
  ctx: UpstreamQueryContext,
  url: string,
  description: string,
): Promise<Record<string, unknown> | null> {
  try {
    const resp = await accessLookup(ctx.upstreamFetch, url, ctx.authHeader)
    if (!resp.ok) {
      logger.fhir.warn(`Upstream ${description} failed`, {
        server: ctx.serverName,
        status: resp.status,
        statusText: resp.statusText,
      })
      return null
    }
    const body: unknown = await resp.json()
    return isRecord(body) ? body : null
  } catch (err) {
    logger.fhir.error(`Upstream ${description} error`, {
      server: ctx.serverName,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
