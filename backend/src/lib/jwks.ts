// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import {
  createLocalJWKSet,
  createRemoteJWKSet,
  errors,
  jwksCache,
  type JWKSCacheInput,
  type JWTVerifyGetKey,
} from 'jose'
import { config } from '../config'
import { ConfigurationError } from './admin-utils'
import { logger } from './logger'
import { CircuitBreaker } from './resilience/circuit-breaker'
import { AuthServerUnavailableError } from './resilience/unavailable'

/** How long after a failed key fetch verification goes straight to the last keys instead of waiting on Keycloak again. */
const RELOAD_RETRY_MS = 30_000

const KEY_FETCH_FAILURES = new Set(['ERR_JOSE_GENERIC', 'ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID'])

/** Keycloak did not hand out a usable key set, as opposed to a set that lacks the token's key. */
function isKeyFetchFailure(error: unknown): boolean {
  return !(error instanceof errors.JOSEError) || KEY_FETCH_FAILURES.has(error.code)
}

/** By JWKS URI, which names the realm, so each tenant keeps its own key cache and cooldown. */
const resolvers = new Map<string, JWTVerifyGetKey>()

/** Verifies with the last keys Keycloak published while it cannot be reached, up to KEYCLOAK_JWKS_MAX_STALE_MS old. */
function staleIfError(uri: string): JWTVerifyGetKey {
  const cache: JWKSCacheInput = {}
  const remote = createRemoteJWKSet(new URL(uri), { [jwksCache]: cache })
  const breaker = new CircuitBreaker({ cooldownMs: RELOAD_RETRY_MS })
  let servingStale = false

  const fallback = (cause: unknown): JWTVerifyGetKey => {
    const { uat, jwks } = cache
    const age = typeof uat === 'number' ? Date.now() - uat : Infinity
    if (!jwks || age > config.keycloak.jwksMaxStaleMs) {
      throw new AuthServerUnavailableError('Keycloak signing keys cannot be fetched', breaker.retryAfterSeconds(), { cause })
    }
    if (!servingStale) {
      servingStale = true
      logger.auth.warn('Keycloak JWKS unreachable, verifying with the last keys fetched', {
        jwksUri: uri,
        ageMs: age,
        error: cause instanceof Error ? cause.message : String(cause),
      })
    }
    return createLocalJWKSet(jwks)
  }

  return async (header, token) => {
    if (!breaker.allow()) return fallback(new Error('Keycloak JWKS fetch recently failed'))(header, token)
    try {
      const key = await remote(header, token)
      breaker.succeeded()
      if (servingStale) logger.auth.info('Keycloak JWKS reachable again', { jwksUri: uri })
      servingStale = false
      return key
    } catch (error) {
      if (!isKeyFetchFailure(error)) {
        breaker.succeeded()
        throw error
      }
      breaker.failed()
      return fallback(error)(header, token)
    }
  }
}

/** Keycloak's signing keys for the current realm. */
export function getJwksResolver(): JWTVerifyGetKey {
  const uri = config.keycloak.jwksUri
  if (!uri) {
    throw new ConfigurationError('Keycloak is not configured - cannot validate tokens')
  }
  const existing = resolvers.get(uri)
  if (existing) return existing
  const resolve = staleIfError(uri)
  resolvers.set(uri, resolve)
  logger.auth.debug('JWKS resolver initialized', { jwksUri: uri })
  return resolve
}
