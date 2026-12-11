// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Keycloak refreshes an offline grant without its RFC 8707 binding (keycloak#53261). The token endpoint exchanges the
// widened token back to the grant's resource through that resource's own client, which the widened aud always names.

import type KcAdminClient from '@keycloak/keycloak-admin-client'
import type ClientRepresentation from '@keycloak/keycloak-admin-client/lib/defs/clientRepresentation'
import { trimTrailingSlashes } from '@proxy-smart/guards'
import { audienceMapper } from '@/lib/audience-mapper'
import { AuthenticationError, ConfigurationError } from '@/lib/admin-utils'
import type { FetchedToken } from '@/lib/cache/token-cache'
import { TenantMap } from '@/lib/cache/tenant-map'
import { readUnverifiedClaims } from '@/lib/jwt-claims'
import { getAdminClient } from '@/lib/kc-admin-factory'
import { SUBJECT_SCOPE, ensureClientScopes } from '@/lib/kc-system-provisioning'
import { logger } from '@/lib/logger'
import { resourceAudienceResolver } from '@/lib/resource-audience'
import { STANDARD_TOKEN_EXCHANGE_ATTR } from '@/lib/resource-server-exchange'
import type { ProtocolMapper } from '@/lib/smart-scope-mappers'
import { getMcpResourceAudience } from '@/lib/token-audience'
import { createTokenExchange, keycloakTokenUrl } from '@/lib/token-exchange-client'
import { optionalString, stringList } from '@/lib/type-guards'

export const RESOURCE_NOT_MATCHING = 'The requested resource is not matching the original request.'

export type RebindDecision =
  | { action: 'keep' }
  | { action: 'rebind'; resource: string }
  | { action: 'refuse'; description: string }

export interface RebindInput {
  /** The resource the grant was authorized for: recorded by the proxy, else by Keycloak in the refresh token. */
  bound?: string
  /** The `resource` the refresh request named. */
  requested?: string
  /** aud of the access token Keycloak issued. */
  aud: unknown
  rebindable?: (resource: string) => boolean
}

/** Only the MCP endpoint: FHIR access control reads the app from azp, which a rebound token names as the resource client. */
export function isRebindableResource(resource: string): boolean {
  return resource === trimTrailingSlashes(getMcpResourceAudience())
}

/** A token is rebound only to the resource its own grant was bound to, so a refresh never gains an audience. */
export function rebindDecision({ bound, requested, aud, rebindable = isRebindableResource }: RebindInput): RebindDecision {
  const grant = bound && trimTrailingSlashes(bound)
  const asked = requested && trimTrailingSlashes(requested)
  const target = grant || asked
  if (!target || !rebindable(target)) return { action: 'keep' }
  if (!grant) return { action: 'refuse', description: `This grant is not bound to ${target}; authorize again with that resource` }
  if (asked && asked !== grant) return { action: 'refuse', description: RESOURCE_NOT_MATCHING }
  const auds = stringList(aud)
  return auds.length === 1 && auds[0] === grant ? { action: 'keep' } : { action: 'rebind', resource: grant }
}

/** The resource Keycloak recorded in a refresh token it issued for a bound grant; it drops it once it widens one. */
export function refreshTokenResource(refreshToken: string): string | undefined {
  return optionalString(readUnverifiedClaims(refreshToken)?.resource)
}

const REBIND_AUDIENCE_MAPPER = 'rebind-resource-audience'

/** Realm and client roles without the `roles` scope's audience resolver, so aud stays the one resource. */
function rebindMappers(resource: string): ProtocolMapper[] {
  const roles = (name: string, protocolMapper: string, claim: string): ProtocolMapper => ({
    name,
    protocol: 'openid-connect',
    protocolMapper,
    consentRequired: false,
    config: { 'claim.name': claim, multivalued: 'true', 'jsonType.label': 'String', 'access.token.claim': 'true', 'introspection.token.claim': 'true' },
  })
  return [
    audienceMapper(resource, 'custom', REBIND_AUDIENCE_MAPPER),
    roles('rebind-realm-roles', 'oidc-usermodel-realm-role-mapper', 'realm_access.roles'),
    roles('rebind-client-roles', 'oidc-usermodel-client-role-mapper', 'resource_access.${client_id}.roles'),
  ]
}

/**
 * Make a resource client able to rebind: standard token exchange, the user's roles, aud = its resource. No login flows
 * or service account are added, so its secret only reissues a token already naming it, for the same user and session.
 */
export async function ensureRebindRequester(admin: KcAdminClient, client: ClientRepresentation, resource: string): Promise<boolean> {
  const { id, clientId } = client
  if (!id || !clientId || client.publicClient || client.bearerOnly) {
    logger.keycloak.warn('The resource client cannot exchange tokens; refreshed tokens stay unbound', { clientId, resource })
    return false
  }
  if (client.attributes?.[STANDARD_TOKEN_EXCHANGE_ATTR] !== 'true' || client.fullScopeAllowed !== true) {
    await admin.clients.update(
      { id },
      { clientId, fullScopeAllowed: true, attributes: { ...(client.attributes ?? {}), [STANDARD_TOKEN_EXCHANGE_ATTR]: 'true' } },
    )
    logger.keycloak.info('Enabled resource rebinding on a resource client', { clientId, resource })
  }
  await ensureClientScopes(admin, id, clientId, 'default', [SUBJECT_SCOPE])
  const present = new Set((await admin.clients.listProtocolMappers({ id })).map((mapper) => mapper.name))
  for (const mapper of rebindMappers(resource).filter((m) => !present.has(m.name))) {
    await admin.clients.addProtocolMapper({ id }, mapper)
  }
  return true
}

async function rebindRequesterSecret(requester: string, resource: string): Promise<string | null> {
  const admin = await getAdminClient()
  if (!admin) return null
  const [client] = await admin.clients.find({ clientId: requester, max: 1 })
  if (!client?.id || !await ensureRebindRequester(admin, client, resource)) return null
  return (await admin.clients.getClientSecret({ id: client.id })).value ?? null
}

/** Startup repair of the MCP endpoint's resource client, so the first refresh after a deploy needs no admin round trip. */
export async function ensureMcpRebindRequester(admin: KcAdminClient): Promise<void> {
  const resource = trimTrailingSlashes(getMcpResourceAudience())
  try {
    const requester = await resourceAudienceResolver.audienceFor(resource)
    const [client] = requester ? await admin.clients.find({ clientId: requester, max: 1 }) : []
    if (!client) {
      logger.keycloak.warn('No resource client holds the MCP resource URL; refreshed MCP tokens cannot be rebound', { resource })
      return
    }
    await ensureRebindRequester(admin, client, resource)
  } catch (error) {
    logger.keycloak.warn('Failed to reconcile the MCP rebinding client', { resource, error: error instanceof Error ? error.message : String(error) })
  }
}

const exchanges = new TenantMap<ReturnType<typeof createTokenExchange>>()

function exchangeFor(requester: string, resource: string): ReturnType<typeof createTokenExchange> {
  const key = `${requester} ${resource}`
  let exchange = exchanges.get(key)
  if (!exchange) {
    exchange = createTokenExchange({
      label: 'resource rebinding',
      clientId: () => requester,
      readSecret: () => rebindRequesterSecret(requester, resource),
      tokenUrl: keycloakTokenUrl,
    })
    exchanges.set(key, exchange)
  }
  return exchange
}

/** A token of the same user and session whose aud is exactly `resource`, from one Keycloak widened. */
export async function rebindToResource(issued: string, resource: string): Promise<FetchedToken> {
  const requester = await resourceAudienceResolver.audienceFor(resource)
  if (!requester) throw new ConfigurationError(`No resource client holds resource_url ${resource}`)
  const claims = readUnverifiedClaims(issued)
  if (!stringList(claims?.aud).includes(requester)) {
    throw new AuthenticationError(`The refreshed token does not name ${requester}, so it cannot be rebound to ${resource}`)
  }
  const subjectExp = typeof claims?.exp === 'number' ? claims.exp : undefined
  const fetched = await exchangeFor(requester, resource).exchange(issued, subjectExp === undefined ? {} : { subjectExp })
  const aud = stringList(readUnverifiedClaims(fetched.token)?.aud)
  if (aud.length !== 1 || aud[0] !== resource) {
    throw new ConfigurationError(`Rebinding through ${requester} issued aud ${JSON.stringify(aud)} instead of ${resource}; check its client scopes`)
  }
  return fetched
}

export type RefreshBinding = { ok: true; token?: FetchedToken } | { ok: false; description: string }

export interface RefreshBindingInput {
  clientId?: string
  bound?: string
  requested?: string
}

/** What the token endpoint returns for a refresh: Keycloak's token, a rebound one, or a refusal; never a widened MCP token. */
export async function bindRefreshedToken(issued: string, { clientId, bound, requested }: RefreshBindingInput): Promise<RefreshBinding> {
  const decision = rebindDecision({ bound, requested, aud: readUnverifiedClaims(issued)?.aud })
  if (decision.action === 'keep') return { ok: true }
  if (decision.action === 'refuse') {
    logger.auth.warn('Refused a refresh for a resource its grant is not bound to', { clientId, bound, requested })
    return { ok: false, description: decision.description }
  }
  try {
    const token = await rebindToResource(issued, decision.resource)
    logger.auth.info('Rebound a refreshed token Keycloak issued without its resource', {
      clientId,
      resource: decision.resource,
      resourceRequested: requested !== undefined,
    })
    return { ok: true, token }
  } catch (error) {
    logger.auth.warn('Could not rebind a refreshed token to its resource', {
      clientId,
      resource: decision.resource,
      error: error instanceof Error ? error.message : String(error),
    })
    return { ok: false, description: `A token bound to ${decision.resource} could not be issued; authorize again` }
  }
}
