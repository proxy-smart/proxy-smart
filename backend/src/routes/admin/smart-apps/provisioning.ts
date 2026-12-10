// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** What happens to a client after its representation is written; each step returns what it could not apply instead of throwing, so a half-provisioned client stays fixable from the admin UI. */

import { logger } from '@/lib/logger'
import { isAudienceMapper, resolvedAudienceMapper } from '@/lib/audience-mapper'
import { ensureScopeMappers, SMART_SCOPE_MAPPERS } from '@/lib/smart-scope-mappers'
import { addClientScopesByName, ensureScopesExist, replaceClientScopes, assignResourceIndicatorsScope } from '@/lib/smart-client-enrichment'
import type KcAdminClient from '@keycloak/keycloak-admin-client'

type ClientScope = { id?: string; name?: string }

interface ClientRef {
  /** Keycloak's internal UUID. */
  id: string
  /** The OAuth client_id, for logs. */
  clientId: string
}

const asError = (error: unknown): string => error instanceof Error ? error.message : String(error)

// ─── Scopes ──────────────────────────────────────────────────────

/** Attach the SMART protocol mappers the named scopes require. */
async function provisionSmartMappers(
  admin: KcAdminClient,
  allClientScopes: ClientScope[],
  scopeNames: string[],
): Promise<void> {
  for (const scopeName of scopeNames) {
    if (!SMART_SCOPE_MAPPERS[scopeName]) continue
    const scope = allClientScopes.find(s => s.name === scopeName)
    if (scope?.id) {
      await ensureScopeMappers(admin, scope.id, scopeName)
    }
  }
}

const scopesNotAttached = (names: string[]): string[] => names.map(name => `scope ${name}`)

/** Assign a new client's scopes, creating any SMART scope that does not exist yet (e.g. user/Claim.cud). */
export async function assignScopesToNewClient(
  admin: KcAdminClient,
  client: ClientRef,
  scopes: { defaultScopes: string[]; optionalScopes: string[] },
): Promise<string[]> {
  const requested = [...scopes.defaultScopes, ...scopes.optionalScopes]
  const allClientScopes = await ensureScopesExist(admin, requested, await admin.clientScopes.find())

  const rejected = [
    ...await addClientScopesByName(admin, client.id, client.clientId, scopes.defaultScopes, allClientScopes, 'default'),
    ...await addClientScopesByName(admin, client.id, client.clientId, scopes.optionalScopes, allClientScopes, 'optional'),
  ]

  await provisionSmartMappers(admin, allClientScopes, requested)

  // RFC 8707: without the resource-indicators default scope, token exchange with a resource param answers invalid_target.
  await assignResourceIndicatorsScope(admin, client.id, client.clientId, allClientScopes)

  logger.admin.debug('Scopes assigned to client', {
    clientId: client.clientId,
    defaultScopes: scopes.defaultScopes,
    optionalScopes: scopes.optionalScopes,
  })
  return scopesNotAttached(rejected)
}

/** Replace an existing client's scope assignment with the requested set. */
export async function replaceScopesForClient(
  admin: KcAdminClient,
  client: ClientRef,
  scopes: { defaultScopes?: string[]; optionalScopes?: string[] },
): Promise<string[]> {
  const requested = [...(scopes.defaultScopes || []), ...(scopes.optionalScopes || [])]
  let allClientScopes: ClientScope[] = await admin.clientScopes.find()
  allClientScopes = await ensureScopesExist(admin, requested, allClientScopes)

  const rejected = await replaceClientScopes(
    admin,
    client.id,
    client.clientId,
    allClientScopes,
    scopes.defaultScopes,
    scopes.optionalScopes,
  )

  // replaceClientScopes wipes the default scopes first, so resource-indicators (RFC 8707) is re-attached.
  await assignResourceIndicatorsScope(admin, client.id, client.clientId, allClientScopes)

  await provisionSmartMappers(admin, allClientScopes, requested)

  logger.admin.debug('Scopes updated for client', {
    clientId: client.clientId,
    defaultScopes: scopes.defaultScopes,
    optionalScopes: scopes.optionalScopes,
  })
  return scopesNotAttached(rejected)
}

/** Offline access is the refresh-token grant, and Keycloak models it as an optional scope. */
export function withOfflineAccess(scopes: { defaultScopes: string[]; optionalScopes: string[] }, allow: boolean | undefined): string[] {
  const listed = [...scopes.defaultScopes, ...scopes.optionalScopes].includes('offline_access')
  return allow && !listed ? [...scopes.optionalScopes, 'offline_access'] : scopes.optionalScopes
}

// ─── Audience mappers ────────────────────────────────────────────

const appAudienceMapper = (admin: KcAdminClient, audience: string) =>
  resolvedAudienceMapper(admin, audience, `audience-${audience}`)

/** Swap a client's audience mappers for exactly the requested set. */
export async function replaceAudienceMappers(
  admin: KcAdminClient,
  client: ClientRef,
  targets: string[],
): Promise<string[]> {
  try {
    const existingMappers = await admin.clients.listProtocolMappers({ id: client.id })
    for (const mapper of existingMappers.filter(isAudienceMapper)) {
      if (mapper.id) {
        await admin.clients.delProtocolMapper({ id: client.id, mapperId: mapper.id })
      }
    }
  } catch (error) {
    logger.admin.warn('Failed to remove audience mappers', { clientId: client.clientId, error: asError(error) })
    return ['audience mappers']
  }

  const failed: string[] = []
  for (const targetClientId of targets) {
    try {
      await admin.clients.addProtocolMapper({ id: client.id }, await appAudienceMapper(admin, targetClientId))
    } catch (error) {
      logger.admin.warn('Failed to add audience mapper', { clientId: client.clientId, targetClientId, error: asError(error) })
      failed.push(`audience ${targetClientId}`)
    }
  }
  logger.admin.debug('Audience mappers updated', { clientId: client.clientId, audienceClients: targets })
  return failed
}

// ─── Client roles ────────────────────────────────────────────────

/** Make a client's roles match the requested set exactly, adding and removing. */
export async function syncClientRoles(
  admin: KcAdminClient,
  client: ClientRef,
  roleNames: string[],
): Promise<string[]> {
  let existingRoles: { name?: string }[]
  try {
    existingRoles = await admin.clients.listRoles({ id: client.id })
  } catch (error) {
    logger.admin.warn('Failed to read client roles', { clientId: client.clientId, error: asError(error) })
    return ['roles']
  }
  const existingNames = new Set(existingRoles.map(role => role.name))
  const desiredNames = new Set(roleNames)
  const failed: string[] = []

  for (const roleName of desiredNames) {
    if (existingNames.has(roleName)) continue
    try {
      await admin.clients.createRole({ id: client.id, name: roleName, description: `Required role for ${client.clientId}` })
      logger.admin.debug('Created client role', { clientId: client.clientId, role: roleName })
    } catch (error) {
      logger.admin.warn('Failed to create client role', { clientId: client.clientId, role: roleName, error: asError(error) })
      failed.push(`role ${roleName}`)
    }
  }

  for (const role of existingRoles) {
    if (!role.name || desiredNames.has(role.name)) continue
    try {
      await admin.clients.delRole({ id: client.id, roleName: role.name })
      logger.admin.debug('Deleted client role', { clientId: client.clientId, role: role.name })
    } catch (error) {
      logger.admin.warn('Failed to delete client role', { clientId: client.clientId, role: role.name, error: asError(error) })
      failed.push(`removal of role ${role.name}`)
    }
  }
  return failed
}

/** The answer for a client whose representation was saved while some provisioning steps did not apply. */
export function unappliedSteps(action: 'created' | 'updated', unapplied: string[]): string | null {
  return unapplied.length > 0 ? `The application was ${action}, but Keycloak did not apply: ${unapplied.join(', ')}` : null
}
