// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { TenantTtlCache } from '@/lib/cache/tenant-ttl-cache'
import { getAdminClient } from '@/lib/kc-admin-factory'
import { logger } from '@/lib/logger'
import { getPreferredIdentityProvider } from '@/lib/smart-client-config-cache'
import { stringEntries } from '@/lib/type-guards'
import { OIDC_PROVIDERS } from '@/lib/upstream-acr'

/** Identity-provider config key: on sign-out the browser also passes through the provider's logoutUrl. */
export const BROWSER_SIGN_OUT_KEY = 'browserSignOut'
/** The /auth route the provider sends the browser back to; it registers the full URL as a post_logout_redirect_uri. */
export const SIGNED_OUT_ROUTE = '/signed-out'

const ENDPOINT_TTL_MS = 30_000
const RETURN_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_RETURNS = 10_000

interface SignOutEndpoint {
  logoutUrl: string
  clientId: string
}

const endpoints = new TenantTtlCache<SignOutEndpoint | null>({ ttlMs: ENDPOINT_TTL_MS })
const pendingReturns = new TenantTtlCache<string>({ ttlMs: RETURN_TTL_MS, maxEntries: MAX_PENDING_RETURNS, cleanupIntervalMs: 60_000 })

async function loadEndpoint(alias: string): Promise<SignOutEndpoint | null> {
  const admin = await getAdminClient()
  const provider = await admin?.identityProviders.findOne({ alias })
  if (!provider?.enabled || !OIDC_PROVIDERS.has(provider.providerId ?? '')) return null
  const settings = stringEntries(provider.config)
  if (settings[BROWSER_SIGN_OUT_KEY] !== 'true' || !settings.logoutUrl || !settings.clientId) return null
  return { logoutUrl: settings.logoutUrl, clientId: settings.clientId }
}

/**
 * The brokered provider's sign-out for the browser, returning to `returnTo` afterwards; null when the
 * client's provider did not ask for it. Keycloak's own call to the provider carries no browser, so it
 * cannot end a provider session Keycloak no longer knows: its own expired, or the user signed in again.
 */
export async function upstreamSignOutUrl(clientId: string | undefined, returnTo: string): Promise<string | null> {
  try {
    const alias = clientId ? await getPreferredIdentityProvider(clientId) : undefined
    if (!alias) return null
    const endpoint = await endpoints.getOrLoad(alias, () => loadEndpoint(alias))
    if (!endpoint) return null

    const state = crypto.randomUUID()
    pendingReturns.set(state, returnTo)
    const url = new URL(endpoint.logoutUrl)
    url.searchParams.set('client_id', endpoint.clientId)
    url.searchParams.set('post_logout_redirect_uri', `${config.baseUrl}/auth${SIGNED_OUT_ROUTE}`)
    url.searchParams.set('state', state)
    return url.href
  } catch (error) {
    logger.auth.warn('Could not prepare the sign-out at the identity provider', { clientId, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** Where a browser returning from the provider was headed; each return is honoured once. */
export function signedOutDestination(state: string | undefined): string | null {
  if (!state) return null
  const destination = pendingReturns.get(state) ?? null
  pendingReturns.delete(state)
  return destination
}

export function forgetUpstreamSignOutEndpoints(): void {
  endpoints.clear()
}
