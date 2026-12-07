// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** RFC 8707 resource clients: one per registered FHIR server, so a token can be issued for, and bound to, each of them. */
import type KcAdminClient from '@keycloak/keycloak-admin-client'
import type ClientRepresentation from '@keycloak/keycloak-admin-client/lib/defs/clientRepresentation'
import { logger } from './logger'
import { RESOURCE_URL_ATTR, clientResourceUrl } from './resource-server-exchange'
import { fhirServerResourceClientId, isFhirServerResourceClient } from './token-audience'

export interface ResourceClientSpec {
  clientId: string
  name: string
  description: string
  resourceUrl: string
}

/** A non-login client that exists only as a named audience holding `resource_url`. */
export function resourceClientRepresentation({ clientId, name, description, resourceUrl }: ResourceClientSpec): ClientRepresentation {
  return {
    clientId,
    name,
    description,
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
    fullScopeAllowed: false,
    attributes: { [RESOURCE_URL_ATTR]: resourceUrl },
  }
}

/** A registered FHIR server; `resourceUrl` is null while its metadata, and so its proxy base, is unknown. */
export interface FhirServerResource {
  identifier: string
  resourceUrl: string | null
}

export interface FhirResourceSync {
  created: string[]
  updated: string[]
  removed: string[]
}

/**
 * Give every server whose base no other enabled client holds its own resource client, correct a drifted
 * `resource_url`, and delete the clients of servers no longer registered. Clients the proxy does not own are never changed.
 */
export async function syncFhirResourceClients(admin: KcAdminClient, servers: FhirServerResource[]): Promise<FhirResourceSync> {
  const clients = await admin.clients.find()
  const owned = new Map<string, ClientRepresentation>()
  for (const client of clients) {
    if (client.clientId && isFhirServerResourceClient(client.clientId)) owned.set(client.clientId, client)
  }
  const heldElsewhere = new Set<string>()
  for (const client of clients) {
    const url = clientResourceUrl(client)
    if (url && client.enabled !== false && !owned.has(client.clientId ?? '')) heldElsewhere.add(url)
  }
  const sync: FhirResourceSync = { created: [], updated: [], removed: [] }
  const kept = new Set<string>()

  for (const { identifier, resourceUrl } of servers) {
    const clientId = fhirServerResourceClientId(identifier)
    if (!resourceUrl) {
      kept.add(clientId)
      continue
    }
    if (heldElsewhere.has(resourceUrl)) continue
    kept.add(clientId)

    const existing = owned.get(clientId)
    if (!existing) {
      await admin.clients.create(resourceClientRepresentation({
        clientId,
        name: `FHIR Resource Server ${identifier} (RFC 8707 resource indicator)`,
        description: `Non-login resource client. Holds resource_url = the proxy FHIR base of server ${identifier}.`,
        resourceUrl,
      }))
      sync.created.push(clientId)
      continue
    }
    if (!existing.id || clientResourceUrl(existing) === resourceUrl) continue
    await admin.clients.update(
      { id: existing.id },
      { clientId, attributes: { ...(existing.attributes ?? {}), [RESOURCE_URL_ATTR]: resourceUrl } },
    )
    sync.updated.push(clientId)
  }

  for (const [clientId, client] of owned) {
    if (kept.has(clientId) || !client.id) continue
    await admin.clients.del({ id: client.id })
    sync.removed.push(clientId)
  }

  if (sync.created.length || sync.updated.length || sync.removed.length) {
    logger.keycloak.info('Reconciled the resource clients of the FHIR servers', { ...sync })
  }
  return sync
}
