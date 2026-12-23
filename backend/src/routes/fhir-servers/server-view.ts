// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Context } from 'elysia'
import {
  ensureServersInitialized,
  fhirResourceUrlFor,
  getAllServers,
  getServerInfoByName,
  publicServerName,
  retryUnknownServers,
  type FHIRServerInfo,
} from '@/lib/fhir-server-store'
import { checkExternalUrlSyntax } from '@proxy-smart/auth'
import { config } from '@/config'
import { logger } from '@/lib/logger'
import { handleAdminError } from '@/lib/admin-error-handler'
import { proxyOAuthEndpoints } from '@/lib/oidc-discovery'
import { outboundUrlPolicy, tenantUrlRejection } from '@/lib/url-validation'
import { upstreamAuthNames } from '@/lib/upstream-auth'
import type { AdminFhirServerListResponseType, ErrorResponseType, FhirServerInfoResponseType, FhirServerListResponseType, FhirServerResponseType } from '@/schemas'

type ServerCoreFields = Omit<FhirServerInfoResponseType, 'endpoints'>

export function serverCoreFields(server: FHIRServerInfo): ServerCoreFields {
  return {
    name: server.name,
    publicName: publicServerName(server),
    url: server.url,
    fhirVersion: server.metadata.fhirVersion,
    serverVersion: server.metadata.serverVersion,
    serverName: server.metadata.serverName,
    supported: server.metadata.supported,
    smartCapabilities: server.metadata.smartCapabilities,
    strictCapabilities: server.strictCapabilities ?? false,
    listedInBrandBundle: server.listedInBrandBundle ?? true,
    organizationIds: server.organizationIds,
    ...(server.upstreamAuth ? { upstreamAuth: server.upstreamAuth } : {}),
  }
}

export function proxyServerEndpoints(server: FHIRServerInfo) {
  const base = fhirResourceUrlFor(server)
  return { base, smartConfig: `${base}/.well-known/smart-configuration`, metadata: `${base}/metadata` }
}

export function fhirServerView(server: FHIRServerInfo): FhirServerResponseType {
  return { id: server.identifier, ...serverCoreFields(server), endpoints: proxyServerEndpoints(server) }
}

/** Every registered server, retrying the ones whose metadata could not be read before. */
export async function fhirServerListView(): Promise<FhirServerListResponseType> {
  await ensureServersInitialized()
  await retryUnknownServers()
  const servers = (await getAllServers()).map(fhirServerView)
  return { totalServers: servers.length, servers }
}

export function fhirServerDetailsView(server: FHIRServerInfo): FhirServerInfoResponseType {
  const oauth = proxyOAuthEndpoints(config.baseUrl)
  return {
    ...serverCoreFields(server),
    endpoints: {
      ...proxyServerEndpoints(server),
      authorize: oauth.authorization_endpoint,
      token: oauth.token_endpoint,
      registration: oauth.registration_endpoint,
      introspection: oauth.introspection_endpoint,
      revocation: oauth.revocation_endpoint,
    },
  }
}

/** GET / for public discovery. */
export async function listFhirServers({ set }: { set: Context['set'] }): Promise<FhirServerListResponseType | ErrorResponseType> {
  try {
    return await fhirServerListView()
  } catch (error) {
    logger.fhir.error('Failed to list FHIR servers', { error })
    return handleAdminError(error, set)
  }
}

export async function listFhirServersForAdmin({ set }: { set: Context['set'] }): Promise<AdminFhirServerListResponseType | ErrorResponseType> {
  const result = await listFhirServers({ set })
  return 'servers' in result ? { ...result, upstreamAuthOptions: upstreamAuthNames() } : result
}

/** GET /:server_id for public discovery and for administration. */
export async function getFhirServer(
  { params, set }: { params: { server_id: string }; set: Context['set'] },
): Promise<FhirServerInfoResponseType | ErrorResponseType> {
  try {
    await ensureServersInitialized()
    const serverInfo = await getServerInfoByName(params.server_id)
    if (!serverInfo) {
      set.status = 404
      return serverNotFound(params.server_id)
    }
    return fhirServerDetailsView(serverInfo)
  } catch (error) {
    logger.fhir.error('Failed to get server information', { serverId: params.server_id, error })
    return handleAdminError(error, set)
  }
}

export function serverNotFound(serverId: string): ErrorResponseType {
  return { error: `FHIR server '${serverId}' not found` }
}

/** The 404 body when the store reports an unknown server, or undefined for any other failure. */
export function storeNotFound(error: unknown): ErrorResponseType | undefined {
  return error instanceof Error && error.message.includes('not found') ? { error: error.message } : undefined
}

/** Why an admin-supplied FHIR base URL is refused, or undefined when it is acceptable. */
export async function serverUrlRejection(url: string): Promise<string | undefined> {
  if (!URL.canParse(url)) return 'Invalid URL format'
  const check = checkExternalUrlSyntax(url, { ...outboundUrlPolicy, allowSingleLabelHosts: true })
  return check.valid ? tenantUrlRejection(url) : `URL rejected: ${check.reason}`
}

/** The 400 body for a server whose metadata could not be read, or undefined for any other failure. */
export function metadataFailure(error: unknown): { error: string; details: string } | undefined {
  if (!(error instanceof Error)) return undefined
  if (error.message.includes('Failed to fetch FHIR metadata')) {
    return { error: 'Unable to connect to FHIR server or server is not responding', details: error.message }
  }
  if (error.message.includes('Invalid FHIR server')) {
    return { error: 'Server is not a valid FHIR server', details: error.message }
  }
  return undefined
}
