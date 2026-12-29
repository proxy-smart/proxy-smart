// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { t, type Static } from 'elysia'
import { FhirEndpoints } from './common'

/**
 * FHIR Server Management schemas
 */

const FhirServerDiscoveryFields = {
  name: t.String({ description: 'Server identifier/name' }),
  publicName: t.Optional(t.String({ description: 'Name clients see in the CapabilityStatement and the brand bundle: the admin-chosen name, else a generic one' })),
  fhirVersion: t.String({ description: 'FHIR version (e.g., R4, R5)' }),
  serverVersion: t.Optional(t.String({ description: 'FHIR server software version' })),
  serverName: t.Optional(t.String({ description: 'FHIR server software name' })),
  supported: t.Boolean({ description: 'Whether the server is supported by this proxy' }),
  smartCapabilities: t.Optional(t.Array(t.String(), { description: 'SMART App Launch capabilities from the server\'s .well-known/smart-configuration' })),
  strictCapabilities: t.Optional(t.Boolean({ description: 'When true, the proxy enforces the FHIR CapabilityStatement (rejects unsupported interactions/operations). When false (default), requests pass through unchecked.' })),
  listedInBrandBundle: t.Optional(t.Boolean({ description: 'Whether the public User-Access Brand Bundle (/branding.json) lists this server, so patient-facing apps offer it. Default true.' })),
}

const FhirServerAdminFields = {
  ...FhirServerDiscoveryFields,
  url: t.String({ description: 'Base URL of the upstream FHIR server; administration only, clients reach it through endpoints.base' }),
  organizationIds: t.Optional(t.Array(t.String(), { description: 'Keycloak Organization IDs this server is assigned to. Empty/undefined means available to all organizations.' })),
  upstreamAuth: t.Optional(t.String({ description: 'The upstream authentication an extension registered that every request to this server goes through, instead of the caller\'s token. Absent: requests carry the caller\'s token.' }))
}

export const FhirServerResponse = t.Object({
  id: t.String({ description: 'Server ID' }),
  ...FhirServerAdminFields,
  endpoints: FhirEndpoints
}, { title: 'FhirServer' })

const FhirServerListEntry = {
  id: t.String({ description: 'Server ID' }),
  error: t.Optional(t.String({ description: 'Error message if server is not reachable' })),
  endpoints: FhirEndpoints
}

const totalServers = t.Number({ description: 'Total number of configured servers' })

export const FhirServerListResponse = t.Object({
  totalServers,
  servers: t.Array(t.Object({ ...FhirServerListEntry, ...FhirServerDiscoveryFields }))
}, { title: 'FhirServerList' })

export const AdminFhirServerListResponse = t.Object({
  totalServers,
  servers: t.Array(t.Object({ ...FhirServerListEntry, ...FhirServerAdminFields })),
  upstreamAuthOptions: t.Array(t.String(), { description: 'Names of the upstream authentications the loaded extensions registered: the values a server\'s upstreamAuth setting accepts. Empty when no extension registered one.' })
}, { title: 'AdminFhirServerList' })

export const FhirServerInfoResponse = t.Object({
  ...FhirServerDiscoveryFields,
  endpoints: FhirEndpoints
}, { title: 'FhirServerDetails' })

export const AdminFhirServerInfoResponse = t.Object({
  ...FhirServerAdminFields,
  endpoints: FhirEndpoints
}, { title: 'AdminFhirServerDetails' })

export const FhirServerConfig = t.Object({
  name: t.String({ description: 'Server identifier' }),
  displayName: t.String({ description: 'Display name for UI' }),
  url: t.String({ description: 'Base URL of the FHIR server' }),
  fhirVersion: t.String({ description: 'FHIR version' }),
  serverName: t.Optional(t.String({ description: 'Server software name' })),
  serverVersion: t.Optional(t.String({ description: 'Server software version' })),
  supported: t.Boolean({ description: 'Whether the server is supported' }),
  enabled: t.Optional(t.Boolean({ description: 'Whether the server is enabled', default: true })),
  endpoints: FhirEndpoints,
  capabilities: t.Optional(t.Array(t.String(), { description: 'FHIR capabilities/interactions' })),
  lastUpdated: t.Optional(t.String({ description: 'Last update timestamp (ISO 8601)' }))
}, { title: 'FhirServerConfig' })

export const AddFhirServerRequest = t.Object({
  url: t.String({ description: 'Base URL of the FHIR server to add' }),
  name: t.Optional(t.String({ description: 'Optional custom name for the server' })),
  organizationIds: t.Optional(t.Array(t.String(), { description: 'Keycloak Organization IDs to assign this server to' }))
}, { title: 'AddFhirServerRequest' })

export const UpdateFhirServerRequest = t.Object({
  url: t.String({ description: 'New base URL for the FHIR server' }),
  name: t.Optional(t.String({ description: 'New name for the server' })),
  organizationIds: t.Optional(t.Array(t.String(), { description: 'Keycloak Organization IDs to assign this server to' }))
}, { title: 'UpdateFhirServerRequest' })

export const UpdateFhirServerSettingsRequest = t.Object({
  strictCapabilities: t.Optional(t.Boolean({ description: 'Enforce the FHIR CapabilityStatement: reject interactions and operations it does not declare' })),
  listedInBrandBundle: t.Optional(t.Boolean({ description: 'List the server in the public User-Access Brand Bundle (/branding.json), where patient-facing apps find it' })),
  upstreamAuth: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()], { description: 'Name of an upstream authentication a loaded extension registered: every request to the server goes through it and the caller\'s Authorization header is never forwarded. null forwards the caller\'s token again.' })),
}, { title: 'UpdateFhirServerSettingsRequest', minProperties: 1 })

export const ServerIdParam = t.Object({
  server_id: t.String({ description: 'Server identifier' })
}, { title: 'ServerIdParam' })

// TypeScript type inference helpers
export type FhirServerResponseType = Static<typeof FhirServerResponse>
export type FhirServerListResponseType = Static<typeof FhirServerListResponse>
export type AdminFhirServerListResponseType = Static<typeof AdminFhirServerListResponse>
export type FhirServerInfoResponseType = Static<typeof FhirServerInfoResponse>
export type AdminFhirServerInfoResponseType = Static<typeof AdminFhirServerInfoResponse>
export type FhirServerConfigType = Static<typeof FhirServerConfig>
export type AddFhirServerRequestType = Static<typeof AddFhirServerRequest>
export type UpdateFhirServerRequestType = Static<typeof UpdateFhirServerRequest>
