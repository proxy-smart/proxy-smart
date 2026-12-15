// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { logger } from './logger'
import { isRecord } from './type-guards'
import type { UpstreamFetch } from './upstream-fetch'

export interface UpstreamQueryContext {
  serverName: string
  authHeader: string
  upstreamFetch: UpstreamFetch
}

/** Headers for an access-control search: no-cache stops the server answering from search results it cached before a write. */
export function accessLookupHeaders(authHeader: string): Record<string, string> {
  return { Accept: 'application/fhir+json', 'Cache-Control': 'no-cache', ...(authHeader && { Authorization: authHeader }) }
}

/** An access-control lookup on the upstream server; null on any failure, so callers fail closed. */
export async function upstreamFhirQuery(
  ctx: UpstreamQueryContext,
  url: string,
  description: string,
): Promise<Record<string, unknown> | null> {
  try {
    const resp = await ctx.upstreamFetch(url, { method: 'GET', headers: accessLookupHeaders(ctx.authHeader) })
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
