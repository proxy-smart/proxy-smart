// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { JSX } from 'hono/jsx/jsx-runtime'
import { renderDocument } from '@proxy-smart/site-kit'

interface HtmlResponseInit {
  status?: number
  headers?: Record<string, string>
}

export function contentSecurityPolicy(frameAncestors: string): string {
  return `base-uri 'self'; object-src 'none'; frame-ancestors ${frameAncestors}`
}

/** Set by the backend itself, so a deployment without the beta's Caddy headers still sends them. */
export const PAGE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': contentSecurityPolicy("'self'"),
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

export function htmlResponse(element: JSX.Element, init: HtmlResponseInit = {}): Response {
  return new Response(renderDocument(element), {
    status: init.status,
    headers: { ...PAGE_SECURITY_HEADERS, ...init.headers, 'Content-Type': 'text/html; charset=utf-8' },
  })
}

/** A browser navigation, which gets a page rather than a JSON error. */
export function acceptsHtml(request: Request): boolean {
  return (request.headers.get('accept') ?? '').includes('text/html')
}

export function jsonLdText(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c')
}
