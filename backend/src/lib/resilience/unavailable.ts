// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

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
