// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// RFC 8707 §2.2 lets a refresh ask for a token to another resource of the same grant. Keycloak binds a grant to the
// one resource of its /authorize, so the proxy refreshes for that one and exchanges the result for the other.

import type { FetchedToken } from '@/lib/cache/token-cache'
import { SUBJECT_SCOPE } from '@/lib/kc-system-provisioning'
import { RESOURCE_INDICATORS_SCOPE } from '@/lib/smart-client-enrichment'
import { createTokenExchange, keycloakTokenUrl, readTokenExchangeClientSecret, type ExchangeClientSpec } from '@/lib/token-exchange-client'
import { TenantMap } from './cache/tenant-map'

/** resource-indicators maps every resource server's audience; roles and the subject scope keep the user's roles and sub. */
const RESOURCE_EXCHANGE_SCOPES = [RESOURCE_INDICATORS_SCOPE, 'roles', SUBJECT_SCOPE] as const

const exchangeClientFor = (primaryResource: string): ExchangeClientSpec => ({
  clientId: primaryResource,
  name: 'Resource token exchange',
  description: 'Exchanges tokens issued for this resource for tokens of the same user for another resource the app was granted (RFC 8707, RFC 8693). Never signs anyone in.',
  scopes: RESOURCE_EXCHANGE_SCOPES,
})

const exchanges = new TenantMap<ReturnType<typeof createTokenExchange>>()

function exchangeFor(primaryResource: string): ReturnType<typeof createTokenExchange> {
  let exchange = exchanges.get(primaryResource)
  if (!exchange) {
    const spec = exchangeClientFor(primaryResource)
    exchange = createTokenExchange({
      label: 'resource',
      clientId: () => spec.clientId,
      readSecret: () => readTokenExchangeClientSecret(spec),
      tokenUrl: keycloakTokenUrl,
    })
    exchanges.set(primaryResource, exchange)
  }
  return exchange
}

/** A token of the same user and session for `audience`, from one Keycloak issued for `primaryResource`. */
export function tokenForResource(subjectToken: string, primaryResource: string, audience: string, subjectExp?: number): Promise<FetchedToken> {
  return exchangeFor(primaryResource).exchange(subjectToken, { audience, ...(subjectExp !== undefined && { subjectExp }) })
}
