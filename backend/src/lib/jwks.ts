// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose'
import { config } from '../config'
import { ConfigurationError } from './admin-utils'
import { logger } from './logger'

/** By JWKS URI, which names the realm, so each tenant keeps its own key cache and cooldown. */
const resolvers = new Map<string, JWTVerifyGetKey>()

/** Keycloak's signing keys for the current realm. */
export function getJwksResolver(): JWTVerifyGetKey {
  const uri = config.keycloak.jwksUri
  if (!uri) {
    throw new ConfigurationError('Keycloak is not configured - cannot validate tokens')
  }
  const existing = resolvers.get(uri)
  if (existing) return existing
  const resolve = createRemoteJWKSet(new URL(uri))
  resolvers.set(uri, resolve)
  logger.auth.debug('JWKS resolver initialized', { jwksUri: uri })
  return resolve
}
