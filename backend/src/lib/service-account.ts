// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { logger } from '@/lib/logger'
import { isRecord, optionalString } from '@/lib/type-guards'
import { TokenCache, fetchedTokenFrom, type FetchedToken } from '@/lib/cache/token-cache'
import { keycloakFetch } from '@/lib/keycloak-fetch'

export interface ServiceAccountRequest {
  clientId: string
  /** Null when the client was never configured. */
  clientSecret: string | null
  scope: string
}

const tokenCache = new TokenCache()

/** Scopes the deployment's `shlExchange` service account must be granted; provisioning reads this list. */
export const SHL_EXCHANGE_CLIENT_SCOPES = ['patient/*.read', 'patient/*.write'] as const

export const SHL_READ_SCOPE = 'openid patient/*.read'

export const SHL_WRITE_SCOPE = 'openid patient/*.read patient/*.write'

/** The deployment's own FHIR service account (the `shlExchange` client), cached per scope until near expiry. */
export async function getServiceAccountToken(scope: string = SHL_READ_SCOPE): Promise<string> {
  return requestServiceAccountToken({
    clientId: config.shlExchange.clientId,
    clientSecret: config.shlExchange.clientSecret,
    scope,
  })
}

/** FHIR JSON headers carrying the deployment's service account token for `scope`. */
export async function serviceAccountFhirHeaders(scope: string = SHL_READ_SCOPE): Promise<Record<string, string>> {
  return {
    'Content-Type': 'application/fhir+json',
    Accept: 'application/fhir+json',
    Authorization: `Bearer ${await getServiceAccountToken(scope)}`,
  }
}

/** A client_credentials token for callers acting as the deployment, cached per client and scope until 30s before expiry. */
export async function requestServiceAccountToken(request: ServiceAccountRequest): Promise<string> {
  const { clientId, scope } = request
  return tokenCache.get(`${clientId}\n${scope}`, () => fetchServiceAccountToken(request))
}

async function fetchServiceAccountToken(request: ServiceAccountRequest): Promise<FetchedToken> {
  const { clientId, clientSecret, scope } = request

  const kcBase = config.keycloak.baseUrl
  const realm = config.keycloak.realm
  if (!kcBase || !realm) throw new Error('Keycloak not configured')
  if (!clientSecret) throw new Error(`No client secret configured for service account "${clientId}"`)

  const tokenUrl = `${kcBase}/realms/${realm}/protocol/openid-connect/token`
  const resp = await keycloakFetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }).toString(),
  })

  if (!resp.ok) {
    const err: unknown = await resp.json().catch(() => undefined)
    const error = isRecord(err) ? optionalString(err.error) : undefined
    const description = isRecord(err) ? optionalString(err.error_description) : undefined
    logger.auth.error('Service account token failed', {
      clientId,
      status: resp.status,
      error,
      description,
    })
    throw new Error(`Service account auth failed: ${description || resp.statusText}`)
  }

  return fetchedTokenFrom(await resp.json())
}
