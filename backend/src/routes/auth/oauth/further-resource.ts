// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// RFC 8707 §2.2: a refresh may ask for an access token to another resource of the same grant, and the refresh
// token stays bound to the whole grant. Keycloak knows only the grant's first resource; the rest go by exchange.

import { trimTrailingSlashes } from '@proxy-smart/guards'
import type { FetchedToken } from '@/lib/cache/token-cache'
import { readUnverifiedClaims } from '@/lib/jwt-claims'
import { logger } from '@/lib/logger'
import { resourceAudienceResolver } from '@/lib/resource-audience'
import { tokenForResource } from '@/lib/resource-token-exchange'
import { stringList } from '@/lib/type-guards'
import { validateAdditionalResource } from './shared'
import { carriedRefreshContext } from './token-launch-context'

export interface FurtherResource {
  resource: string
  /** The client id Keycloak names that resource's audience by. */
  audience: string
}

/**
 * The resource a refresh names when its grant named it besides its own and the client still holds it; else null,
 * and Keycloak judges the request as it stands. Read before Keycloak redeems the refresh token, only to route it.
 */
export async function furtherResourceOf(refreshToken: string, clientId: string | undefined, requested: string): Promise<FurtherResource | null> {
  if (!clientId) return null
  const resource = trimTrailingSlashes(requested)
  const carried = await carriedRefreshContext(refreshToken, clientId)
  if (!carried?.resources?.includes(resource)) return null
  if (await validateAdditionalResource(clientId, resource)) return null
  const audience = await resourceAudienceResolver.audienceFor(resource)
  return audience ? { resource, audience } : null
}

/** The issued token exchanged for one of the same user and session for the further resource; null when Keycloak refused. */
export async function furtherResourceToken(issued: string, further: FurtherResource): Promise<FetchedToken | null> {
  const claims = readUnverifiedClaims(issued)
  const [primary] = stringList(claims?.aud)
  if (!primary) return null
  try {
    return await tokenForResource(issued, primary, further.audience, typeof claims?.exp === 'number' ? claims.exp : undefined)
  } catch (error) {
    logger.auth.warn('Could not exchange a refreshed token for a further resource', {
      resource: further.resource,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
