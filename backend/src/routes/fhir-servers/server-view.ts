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
import type {
  AdminFhirServerInfoResponseType, AdminFhirServerListResponseType, ErrorResponseType,
  FhirServerInfoResponseType, FhirServerListResponseType, FhirServerResponseType,
} from '@/schemas'

type DiscoveryFields = Omit<FhirServerInfoResponseType, 'endpoints'>
type AdminFields = Omit<AdminFhirServerInfoResponseType, 'endpoints'>

function discoveryFields(server: FHIRServerInfo): DiscoveryFields {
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
  }
}

function adminFields(server: FHIRServerInfo): AdminFields {
  return {
    ...discoveryFields(server),
    organizationIds: server.organizationIds,
    ...(server.upstreamAuth ? { upstreamAuth: server.upstreamAuth } : {}),
  }
}

export function proxyServerEndpoints(server: FHIRServerInfo) {
  const base = fhirResourceUrlFor(server)
  return { base, smartConfig: `${base}/.well-known/smart-configuration`, metadata: `${base}/metadata` }
}

function discoveryEndpoints(server: FHIRServerInfo) {
  const oauth = proxyOAuthEndpoints(config.baseUrl)
  return {
    ...proxyServerEndpoints(server),
    authorize: oauth.authorization_endpoint,
    token: oauth.token_endpoint,
    registration: oauth.registration_endpoint,
    introspection: oauth.introspection_endpoint,
    revocation: oauth.revocation_endpoint,
  }
}

/** A server as administration answers for it. */
export function fhirServerView(server: FHIRServerInfo): FhirServerResponseType {
  return { id: server.identifier, ...adminFields(server), endpoints: proxyServerEndpoints(server) }
}

type Answering = { set: Context['set'] }

/** Every registered server, retrying the ones whose metadata could not be read before. */
async function answerServerList<T>({ set }: Answering, view: (servers: FHIRServerInfo[]) => T): Promise<T | ErrorResponseType> {
  try {
    await ensureServersInitialized()
    await retryUnknownServers()
    return view(await getAllServers())
  } catch (error) {
    logger.fhir.error('Failed to list FHIR servers', { error })
    return handleAdminError(error, set)
  }
}

async function answerServer<T>(
  { params, set }: Answering & { params: { server_id: string } },
  view: (server: FHIRServerInfo) => T,
): Promise<T | ErrorResponseType> {
  try {
    await ensureServersInitialized()
    const server = await getServerInfoByName(params.server_id)
    if (!server) {
      set.status = 404
      return serverNotFound(params.server_id)
    }
    return view(server)
  } catch (error) {
    logger.fhir.error('Failed to get server information', { serverId: params.server_id, error })
    return handleAdminError(error, set)
  }
}

export function listFhirServers(ctx: Answering): Promise<FhirServerListResponseType | ErrorResponseType> {
  return answerServerList(ctx, (servers) => ({
    totalServers: servers.length,
    servers: servers.map((server) => ({ id: server.identifier, ...discoveryFields(server), endpoints: proxyServerEndpoints(server) })),
  }))
}

export function listFhirServersForAdmin(ctx: Answering): Promise<AdminFhirServerListResponseType | ErrorResponseType> {
  return answerServerList(ctx, (servers) => ({
    totalServers: servers.length, servers: servers.map(fhirServerView), upstreamAuthOptions: upstreamAuthNames(),
  }))
}

export function getFhirServer(ctx: Answering & { params: { server_id: string } }): Promise<FhirServerInfoResponseType | ErrorResponseType> {
  return answerServer(ctx, (server) => ({ ...discoveryFields(server), endpoints: discoveryEndpoints(server) }))
}

export function getFhirServerForAdmin(ctx: Answering & { params: { server_id: string } }): Promise<AdminFhirServerInfoResponseType | ErrorResponseType> {
  return answerServer(ctx, (server) => ({ ...adminFields(server), endpoints: discoveryEndpoints(server) }))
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
