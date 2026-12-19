// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isErrnoException } from '../type-guards'

export interface RetryLaterControl {
  status?: number | string
  headers: Record<string, string | number>
}

/** A dependency the request needs is down or too slow; the caller should retry after `retryAfterSeconds`. */
export class DependencyUnavailableError extends Error {
  constructor(message: string, readonly retryAfterSeconds: number, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DependencyUnavailableError'
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/** Keycloak cannot be reached and no signing key it published is recent enough to verify with. */
export class AuthServerUnavailableError extends DependencyUnavailableError {
  constructor(message: string, retryAfterSeconds: number, options?: ErrorOptions) {
    super(message, retryAfterSeconds, options)
    this.name = 'AuthServerUnavailableError'
  }
}

/** Sets 503 with a Retry-After of at least one second. */
export function retryLater(set: RetryLaterControl, retryAfterSeconds: number, status = 503): void {
  set.status = status
  set.headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterSeconds)))
}

/** The JSON answer for a request refused because a dependency is unavailable. */
export function unavailableResponse(set: RetryLaterControl, error: DependencyUnavailableError): { error: string; error_description: string } {
  retryLater(set, error.retryAfterSeconds)
  return { error: 'temporarily_unavailable', error_description: error.message }
}

/** An upstream request cut by its time limit: AbortSignal.timeout raises TimeoutError, an AbortController AbortError. */
export function isUpstreamTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

/** Node and Bun codes for a host that could not be reached or dropped the connection. */
const CONNECTION_FAILURE_CODES = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'ECONNRESET', 'ConnectionReset', 'ConnectionClosed', 'FailedToOpenSocket',
  'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET',
])

/** The request never got an answer: it timed out, or the host refused, reset or could not be found. */
export function isUnreachable(error: unknown): boolean {
  if (isUpstreamTimeout(error)) return true
  if (isErrnoException(error) && CONNECTION_FAILURE_CODES.has(error.code)) return true
  const message = error instanceof Error ? error.message : ''
  return message.includes('fetch failed') || message.includes('Unable to connect')
}
