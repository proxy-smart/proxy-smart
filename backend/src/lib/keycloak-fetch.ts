// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { DependencyUnavailableError, isUnreachable } from './resilience/unavailable'
import { tracedFetch } from './tracing/client-spans'

/** What a client is told to wait before retrying a request Keycloak could not serve. */
export const KEYCLOAK_RETRY_AFTER_SECONDS = 5

/** Keycloak did not answer within KEYCLOAK_REQUEST_TIMEOUT_MS, or could not be reached at all. */
export class KeycloakUnavailableError extends DependencyUnavailableError {
  constructor(options?: ErrorOptions) {
    super('The authorization server cannot be reached', KEYCLOAK_RETRY_AFTER_SECONDS, options)
    this.name = 'KeycloakUnavailableError'
  }
}

/** A fresh deadline per call, combined with any signal the caller passes. */
export function keycloakSignal(signal?: AbortSignal | null): AbortSignal {
  const deadline = AbortSignal.timeout(config.keycloak.requestTimeoutMs)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

/** fetch for every Keycloak call: bounded by the deadline, a timeout or connection failure surfacing as KeycloakUnavailableError. */
export async function keycloakFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  try {
    return await tracedFetch('keycloak', url, init, (traced) => fetch(url, { ...traced, signal: keycloakSignal(init.signal) }))
  } catch (error) {
    if (isUnreachable(error)) throw new KeycloakUnavailableError({ cause: error })
    throw error
  }
}
