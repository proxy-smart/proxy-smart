// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** Shortens SHL viewer URLs only; the manifest URL inside the payload must stay directly POST-able per the SHL spec. */
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { config } from '@/config'
import { logger } from '@/lib/logger'

interface ShortenRequest {
  url: string
  slug?: string
  expires_at?: string
  max_uses?: number
}

/** The part of the shortener's answer this client relies on; it also returns slug, target_url and limits. */
const ShortenResponse = Type.Object({ short_url: Type.String() })

export interface ShortenOptions {
  /** Optional custom slug (1-64 chars, [A-Za-z0-9_-]) */
  slug?: string
  /** ISO 8601 expiration date (must be in the future) */
  expiresAt?: string
  /** Maximum number of redirects before the link returns 410 Gone */
  maxUses?: number
}

/** The short URL, or null when the shortener is disabled or fails. */
export async function shortenUrl(url: string, options?: ShortenOptions): Promise<string | null> {
  const { baseUrl } = config.urlShortener
  if (!baseUrl || !config.urlShortener.enabled) return null

  try {
    const body: ShortenRequest = { url }
    if (options?.slug) body.slug = options.slug
    if (options?.expiresAt) body.expires_at = options.expiresAt
    if (options?.maxUses) body.max_uses = options.maxUses

    const res = await fetch(`${baseUrl}/api/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })

    if (!res.ok) {
      logger.auth.warn('URL shortener returned non-OK', {
        status: res.status,
        body: await res.text().catch(() => ''),
      })
      return null
    }

    const data: unknown = await res.json()
    if (!Value.Check(ShortenResponse, data)) {
      logger.auth.warn('URL shortener answered without a short_url')
      return null
    }
    return data.short_url
  } catch (error) {
    logger.auth.warn('URL shortener request failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
