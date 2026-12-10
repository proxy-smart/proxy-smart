// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Keycloak narrows an RFC 8707 token's aud to the requested resource, and standard token exchange only
// accepts a requester named in aud, so the MCP endpoint exchanges through a client whose id is its URL.

import { createHash } from 'node:crypto'
import type KcAdminClient from '@keycloak/keycloak-admin-client'
import { TokenCache } from '@/lib/cache/token-cache'
import { SUBJECT_SCOPE } from '@/lib/kc-system-provisioning'
import {
  createTokenExchange,
  ensureTokenExchangeClient,
  keycloakTokenUrl,
  readTokenExchangeClientSecret,
  type ExchangeClientSpec,
} from '@/lib/token-exchange-client'
import { logger } from '@/lib/logger'
import { getMcpResourceAudience } from '@/lib/token-audience'
import { stringList } from '@/lib/type-guards'

const MAX_CACHED_TOKENS = 1_000

/** The confidential client that exchanges MCP-audienced tokens; its id is the MCP resource URL. */
export function adminTokenExchangeClientId(): string {
  return getMcpResourceAudience()
}

export interface SubjectClaims {
  iss?: unknown
  aud?: unknown
  azp?: unknown
  exp?: unknown
}

/** Keycloak's Admin API audience: the issuer with `/realms/` turned into `/admin/realms/`. */
export function adminApiAudienceOf(issuer: string): string | null {
  const at = issuer.lastIndexOf('/realms/')
  return at < 0 ? null : `${issuer.slice(0, at)}/admin${issuer.slice(at)}`
}

export function hasAdminApiAudience(claims: SubjectClaims): boolean {
  const audience = typeof claims.iss === 'string' ? adminApiAudienceOf(claims.iss) : null
  return audience !== null && stringList(claims.aud).includes(audience)
}

export interface AdminTokenExchangeDeps {
  clientId: () => string
  /** The exchange client's current secret, or null when the client does not exist. */
  readSecret: () => Promise<string | null>
  tokenUrl: () => string | null
  nowSeconds?: () => number
}

export function createAdminTokenExchanger(deps: AdminTokenExchangeDeps) {
  const tokens = new TokenCache({ maxEntries: MAX_CACHED_TOKENS })
  const exchanger = createTokenExchange({ ...deps, label: 'Admin API' })

  return {
    /** The token to send to the Admin API for this caller: their own when Keycloak accepts it, else an exchanged one. */
    async tokenFor(subjectToken: string, claims: SubjectClaims): Promise<string> {
      if (hasAdminApiAudience(claims)) return subjectToken
      const aud = stringList(claims.aud)
      if (!aud.includes(deps.clientId())) {
        logger.auth.warn('Forwarding a token Keycloak will refuse: it has neither the Admin API audience nor the exchange client\'s', {
          aud,
          azp: typeof claims.azp === 'string' ? claims.azp : undefined,
          exchangeClient: deps.clientId(),
        })
        return subjectToken
      }
      const subjectExp = typeof claims.exp === 'number' ? claims.exp : undefined
      const key = createHash('sha256').update(subjectToken).digest('base64url')
      return tokens.get(key, () => exchanger.exchange(subjectToken, { subjectExp }))
    },

    reset(): void {
      tokens.clear()
      exchanger.reset()
    },
  }
}

/** kc-admin-api adds the Admin API audience; roles and the subject scope keep the caller's realm-management roles and sub. */
const ADMIN_TOKEN_EXCHANGE_SCOPES = ['kc-admin-api', 'roles', SUBJECT_SCOPE] as const

const adminExchangeClient = (): ExchangeClientSpec => ({
  clientId: adminTokenExchangeClientId(),
  name: 'Admin API token exchange (MCP)',
  description: 'Exchanges tokens issued for the MCP endpoint for Admin API tokens of the same user (RFC 8693). Never signs anyone in.',
  scopes: ADMIN_TOKEN_EXCHANGE_SCOPES,
})

/**
 * Create or repair the client the backend exchanges MCP-audienced user tokens with for Admin API tokens of the
 * same user. Exchange only, no service account: its secret yields nothing beyond what the subject token's user holds.
 */
export function ensureAdminTokenExchangeClient(admin: KcAdminClient): Promise<void> {
  return ensureTokenExchangeClient(admin, adminExchangeClient())
}

const defaultExchanger = createAdminTokenExchanger({
  clientId: adminTokenExchangeClientId,
  readSecret: () => readTokenExchangeClientSecret(adminExchangeClient()),
  tokenUrl: keycloakTokenUrl,
})

export function adminApiTokenFor(subjectToken: string, claims: SubjectClaims): Promise<string> {
  return defaultExchanger.tokenFor(subjectToken, claims)
}
