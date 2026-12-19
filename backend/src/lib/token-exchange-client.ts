// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Keycloak's standard token exchange (RFC 8693) through a confidential, exchange-only client of the proxy.
// It only accepts a requester named in the subject token's aud, so each client's id is the resource URL it exchanges for.

import type KcAdminClient from '@keycloak/keycloak-admin-client'
import { KeycloakAdapter } from '@proxy-smart/auth'
import { config } from '@/config'
import { AuthenticationError, ConfigurationError, TokenExchangeRefusedError } from '@/lib/admin-utils'
import { fetchedTokenFrom, type FetchedToken } from '@/lib/cache/token-cache'
import { getAdminClient } from '@/lib/kc-admin-factory'
import { ensureClientScopes } from '@/lib/kc-system-provisioning'
import { selfOnboardedKind } from '@/lib/realm-clients'
import { STANDARD_TOKEN_EXCHANGE_ATTR } from '@/lib/resource-server-exchange'
import { logger } from '@/lib/logger'
import { TOKEN_EXCHANGE_GRANT } from '@/lib/token-actor'
import { isRecord, optionalString } from '@/lib/type-guards'
import { keycloakFetch } from '@/lib/keycloak-fetch'

const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'

export interface TokenExchangeDeps {
  /** What the exchange is for, in log lines and errors. */
  label: string
  clientId: () => string
  /** The exchange client's current secret, or null when the client does not exist. */
  readSecret: () => Promise<string | null>
  tokenUrl: () => string | null
  nowSeconds?: () => number
}

export interface ExchangeRequest {
  /** A client id to narrow the issued token's aud to; omitted, the client's own scopes decide it. */
  audience?: string
  /** The subject token's exp: an exchanged token never outlives it. */
  subjectExp?: number
}

function exchangeRefusal(label: string, status: number, body: unknown): Error {
  const error = isRecord(body) ? optionalString(body.error) : undefined
  const description = isRecord(body) ? optionalString(body.error_description) : undefined
  logger.auth.warn(`Keycloak refused the ${label} token exchange`, { status, error, description })
  const reason = [error ?? `HTTP ${status}`, description].filter(Boolean).join(': ')
  if (status === 400 && (error === 'invalid_grant' || error === 'invalid_token' || description === 'Invalid token')) {
    return new AuthenticationError(`Keycloak no longer accepts the access token for the ${label} token exchange (${reason}); sign in again`)
  }
  return new TokenExchangeRefusedError(`Keycloak refused the ${label} token exchange (${reason})`, error, description)
}

export function createTokenExchange(deps: TokenExchangeDeps) {
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
  let secret: Promise<string | null> | null = null

  async function request(subjectToken: string, tokenUrl: string, audience: string | undefined): Promise<Response> {
    secret ??= deps.readSecret()
    const clientSecret = await secret.catch((error: unknown) => {
      secret = null
      throw error
    })
    if (!clientSecret) {
      secret = null
      throw new ConfigurationError(`The ${deps.label} token exchange client ${deps.clientId()} is not provisioned`)
    }
    return keycloakFetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: deps.clientId(),
        client_secret: clientSecret,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        ...(audience && { audience }),
      }),
    })
  }

  return {
    async exchange(subjectToken: string, { audience, subjectExp }: ExchangeRequest = {}): Promise<FetchedToken> {
      const tokenUrl = deps.tokenUrl()
      if (!tokenUrl) throw new ConfigurationError('Keycloak is not configured')

      let res = await request(subjectToken, tokenUrl, audience)
      if (res.status === 401) {
        secret = null
        res = await request(subjectToken, tokenUrl, audience)
      }
      const body: unknown = await res.json().catch(() => undefined)
      if (!res.ok) throw exchangeRefusal(deps.label, res.status, body)

      const fetched = fetchedTokenFrom(body)
      if (subjectExp === undefined) return fetched
      const remaining = subjectExp - nowSeconds()
      return { ...fetched, expiresInSeconds: Math.min(fetched.expiresInSeconds ?? remaining, remaining) }
    },

    reset(): void {
      secret = null
    },
  }
}

export interface ExchangeClientSpec {
  clientId: string
  name: string
  description: string
  scopes: readonly string[]
}

/** Create or repair an exchange-only client: no service account, so its secret yields nothing beyond the subject's own grant. */
export async function ensureTokenExchangeClient(admin: KcAdminClient, spec: ExchangeClientSpec): Promise<void> {
  const { clientId } = spec
  try {
    const [existing] = await admin.clients.find({ clientId, max: 1 })
    if (!existing) {
      await admin.clients.create({
        clientId,
        name: spec.name,
        description: spec.description,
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
        defaultClientScopes: [...spec.scopes],
        optionalClientScopes: [],
        attributes: { [STANDARD_TOKEN_EXCHANGE_ATTR]: 'true' },
      })
      logger.keycloak.info('Created a token exchange client', { clientId, name: spec.name })
      return
    }

    if (!existing.id || existing.publicClient || existing.bearerOnly || selfOnboardedKind(existing) !== null) {
      logger.keycloak.warn('A token exchange client id names a client the proxy does not own; left as is', { clientId })
      return
    }
    if (existing.attributes?.[STANDARD_TOKEN_EXCHANGE_ATTR] !== 'true') {
      await admin.clients.update(
        { id: existing.id },
        { clientId, attributes: { ...(existing.attributes ?? {}), [STANDARD_TOKEN_EXCHANGE_ATTR]: 'true' } },
      )
      logger.keycloak.info('Enabled standard token exchange on a token exchange client', { clientId })
    }
    await ensureClientScopes(admin, existing.id, clientId, 'default', spec.scopes)
  } catch (error) {
    logger.keycloak.warn('Failed to reconcile a token exchange client', {
      clientId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** The exchange client's secret; provisions the client first when it does not exist yet. */
export async function readTokenExchangeClientSecret(spec: ExchangeClientSpec): Promise<string | null> {
  const admin = await getAdminClient()
  if (!admin) return null
  let [client] = await admin.clients.find({ clientId: spec.clientId, max: 1 })
  if (!client) {
    await ensureTokenExchangeClient(admin, spec)
    ;[client] = await admin.clients.find({ clientId: spec.clientId, max: 1 })
  }
  if (!client?.id || client.publicClient) return null
  return (await admin.clients.getClientSecret({ id: client.id })).value ?? null
}

export function keycloakTokenUrl(): string | null {
  const { baseUrl, realm } = config.keycloak
  return baseUrl && realm ? new KeycloakAdapter({ baseUrl, realm }).getTokenUrl() : null
}
