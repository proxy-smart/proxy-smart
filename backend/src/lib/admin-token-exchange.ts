// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Keycloak narrows an RFC 8707 token's aud to the requested resource, and standard token exchange only
// accepts a requester named in aud, so the MCP endpoint exchanges through a client whose id is its URL.

import { createHash } from 'node:crypto'
import type KcAdminClient from '@keycloak/keycloak-admin-client'
import { KeycloakAdapter } from '@proxy-smart/auth'
import { config } from '@/config'
import { AuthenticationError, ConfigurationError } from '@/lib/admin-utils'
import { TokenCache, fetchedTokenFrom, type FetchedToken } from '@/lib/cache/token-cache'
import { getAdminClient } from '@/lib/kc-admin-factory'
import { SUBJECT_SCOPE, ensureClientScopes } from '@/lib/kc-system-provisioning'
import { selfOnboardedKind } from '@/lib/realm-clients'
import { STANDARD_TOKEN_EXCHANGE_ATTR } from '@/lib/resource-server-exchange'
import { logger } from '@/lib/logger'
import { TOKEN_EXCHANGE_GRANT } from '@/lib/token-actor'
import { getMcpResourceAudience } from '@/lib/token-audience'
import { isRecord, optionalString, stringList } from '@/lib/type-guards'

const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'
const MAX_CACHED_TOKENS = 1_000

/** The confidential client that exchanges MCP-audienced tokens; its id is the MCP resource URL. */
export function adminTokenExchangeClientId(): string {
  return getMcpResourceAudience()
}

export interface SubjectClaims {
  iss?: unknown
  aud?: unknown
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

function exchangeRefusal(status: number, body: unknown): Error {
  const error = isRecord(body) ? optionalString(body.error) : undefined
  const description = isRecord(body) ? optionalString(body.error_description) : undefined
  logger.auth.warn('Keycloak refused the Admin API token exchange', { status, error, description })
  if (status === 400 && (error === 'invalid_grant' || error === 'invalid_token' || description === 'Invalid token')) {
    return new AuthenticationError('The access token is no longer valid for Keycloak; sign in again')
  }
  return new ConfigurationError(`Keycloak refused the Admin API token exchange (${error ?? `HTTP ${status}`}); see the backend log`)
}

export function createAdminTokenExchanger(deps: AdminTokenExchangeDeps) {
  const tokens = new TokenCache({ maxEntries: MAX_CACHED_TOKENS })
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
  let secret: Promise<string | null> | null = null

  async function request(subjectToken: string, tokenUrl: string): Promise<Response> {
    secret ??= deps.readSecret()
    const clientSecret = await secret.catch((error: unknown) => {
      secret = null
      throw error
    })
    if (!clientSecret) {
      secret = null
      throw new ConfigurationError(`The Admin API token exchange client ${deps.clientId()} is not provisioned`)
    }
    return fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: deps.clientId(),
        client_secret: clientSecret,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
      }),
    })
  }

  async function exchange(subjectToken: string, subjectExp: number | undefined): Promise<FetchedToken> {
    const tokenUrl = deps.tokenUrl()
    if (!tokenUrl) throw new ConfigurationError('Keycloak is not configured')

    let res = await request(subjectToken, tokenUrl)
    if (res.status === 401) {
      secret = null
      res = await request(subjectToken, tokenUrl)
    }
    const body: unknown = await res.json().catch(() => undefined)
    if (!res.ok) throw exchangeRefusal(res.status, body)

    const fetched = fetchedTokenFrom(body)
    if (subjectExp === undefined) return fetched
    const remaining = subjectExp - nowSeconds()
    return { ...fetched, expiresInSeconds: Math.min(fetched.expiresInSeconds ?? remaining, remaining) }
  }

  return {
    /** The token to send to the Admin API for this caller: their own when Keycloak accepts it, else an exchanged one. */
    async tokenFor(subjectToken: string, claims: SubjectClaims): Promise<string> {
      if (hasAdminApiAudience(claims) || !stringList(claims.aud).includes(deps.clientId())) return subjectToken
      const exp = typeof claims.exp === 'number' ? claims.exp : undefined
      const key = createHash('sha256').update(subjectToken).digest('base64url')
      return tokens.get(key, () => exchange(subjectToken, exp))
    },

    reset(): void {
      tokens.clear()
      secret = null
    },
  }
}

/** kc-admin-api adds the Admin API audience; roles and the subject scope keep the caller's realm-management roles and sub. */
const ADMIN_TOKEN_EXCHANGE_SCOPES = ['kc-admin-api', 'roles', SUBJECT_SCOPE] as const

/**
 * Create or repair the client the backend exchanges MCP-audienced user tokens with for Admin API tokens of the
 * same user. Exchange only, no service account: its secret yields nothing beyond what the subject token's user holds.
 */
export async function ensureAdminTokenExchangeClient(admin: KcAdminClient): Promise<void> {
  const clientId = adminTokenExchangeClientId()
  try {
    const [existing] = await admin.clients.find({ clientId, max: 1 })
    if (!existing) {
      await admin.clients.create({
        clientId,
        name: 'Admin API token exchange (MCP)',
        description: 'Exchanges tokens issued for the MCP endpoint for Admin API tokens of the same user (RFC 8693). Never signs anyone in.',
        enabled: true,
        protocol: 'openid-connect',
        clientAuthenticatorType: 'client-secret',
        publicClient: false,
        bearerOnly: false,
        standardFlowEnabled: false,
        implicitFlowEnabled: false,
        directAccessGrantsEnabled: false,
        serviceAccountsEnabled: false,
        authorizationServicesEnabled: false,
        fullScopeAllowed: true,
        defaultClientScopes: [...ADMIN_TOKEN_EXCHANGE_SCOPES],
        optionalClientScopes: [],
        attributes: { [STANDARD_TOKEN_EXCHANGE_ATTR]: 'true' },
      })
      logger.keycloak.info('Created the Admin API token exchange client', { clientId })
      return
    }

    if (!existing.id || existing.publicClient || existing.bearerOnly || selfOnboardedKind(existing) !== null) {
      logger.keycloak.warn('The Admin API token exchange client id names a client the proxy does not own; left as is', { clientId })
      return
    }
    if (existing.attributes?.[STANDARD_TOKEN_EXCHANGE_ATTR] !== 'true') {
      await admin.clients.update(
        { id: existing.id },
        { clientId, attributes: { ...(existing.attributes ?? {}), [STANDARD_TOKEN_EXCHANGE_ATTR]: 'true' } },
      )
      logger.keycloak.info('Enabled standard token exchange on the Admin API token exchange client', { clientId })
    }
    await ensureClientScopes(admin, existing.id, clientId, 'default', ADMIN_TOKEN_EXCHANGE_SCOPES)
  } catch (error) {
    logger.keycloak.warn('Failed to reconcile the Admin API token exchange client', {
      clientId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** The exchange client's secret; provisions the client first when startup could not. */
async function readExchangeClientSecret(): Promise<string | null> {
  const admin = await getAdminClient()
  if (!admin) return null
  const clientId = adminTokenExchangeClientId()
  let [client] = await admin.clients.find({ clientId, max: 1 })
  if (!client) {
    await ensureAdminTokenExchangeClient(admin)
    ;[client] = await admin.clients.find({ clientId, max: 1 })
  }
  if (!client?.id || client.publicClient) return null
  return (await admin.clients.getClientSecret({ id: client.id })).value ?? null
}

function tokenUrlFromConfig(): string | null {
  const { baseUrl, realm } = config.keycloak
  return baseUrl && realm ? new KeycloakAdapter({ baseUrl, realm }).getTokenUrl() : null
}

const defaultExchanger = createAdminTokenExchanger({
  clientId: adminTokenExchangeClientId,
  readSecret: readExchangeClientSecret,
  tokenUrl: tokenUrlFromConfig,
})

export function adminApiTokenFor(subjectToken: string, claims: SubjectClaims): Promise<string> {
  return defaultExchanger.tokenFor(subjectToken, claims)
}
