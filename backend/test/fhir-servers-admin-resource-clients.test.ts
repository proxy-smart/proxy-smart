// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock } from 'bun:test'
import { optionalString } from '@proxy-smart/guards'
import { mockLoggerModule } from './helpers/mock-logger'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { mockFhirServerStore } from './helpers/fhir-server-store'

const PROXY_FHIR = 'http://localhost:8445/proxy-smart-backend'
const server = (identifier: string) => ({
  identifier,
  name: identifier,
  url: `https://upstream.example.com/${identifier}`,
  metadata: { fhirVersion: 'R4', serverName: identifier, supported: true },
  lastUpdated: 0,
})
const baseOf = (identifier: string) => `${PROXY_FHIR}/${identifier}/R4`

let registered = [server('hapi-fhir-server')]

mockLoggerModule()
mock.module('@/lib/auth', () => ({ validateAdminToken: async () => ({ sub: 'admin' }) }))
mockFhirServerStore({
  DEFAULT_PUBLIC_SERVER_NAME: 'FHIR Server',
  publicServerName: () => 'FHIR Server',
  ensureServersInitialized: async () => {},
  retryUnknownServers: async () => {},
  getAllServers: async () => registered,
  getServerInfoByName: async (name: string) => registered.find((s) => s.identifier === name) ?? null,
  fhirResourceUrlFor: (s: { identifier: string }) => baseOf(s.identifier),
  addServer: async () => {
    const added = server('healthlake')
    registered = [...registered, added]
    return added
  },
  deleteServer: async (identifier: string) => {
    registered = registered.filter((s) => s.identifier !== identifier)
  },
  updateServer: async () => null,
  refreshServer: async () => null,
  setStrictCapabilities: async () => null,
})

const { fhirServerResourceClientId } = await import('../src/lib/token-audience')
const SECOND_CLIENT = fhirServerResourceClientId('healthlake')

const fake = fakeKcAdmin({
  clients: [{ id: 'kc-fhir', clientId: 'fhir-resource-server', enabled: true, attributes: { resource_url: baseOf('hapi-fhir-server') } }],
})
mockKcAdminFactory(async () => fake.admin)

const { fhirServersAdminRoutes } = await import('../src/routes/fhir-servers/admin')

const send = (method: string, path: string, body?: unknown) => fhirServersAdminRoutes.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
  ...(body !== undefined && { body: JSON.stringify(body) }),
}))

describe('FHIR server registry changes reconcile the resource clients', () => {
  it.serial('registering a server creates its resource client right away', async () => {
    const res = await send('POST', '/fhir-servers', { url: 'https://upstream.example.com/healthlake' })

    expect(res.status).toBe(200)
    const fhirClients = fake.created.filter((c) => c.clientId?.startsWith('fhir-resource-server'))
    expect(fhirClients.map((c) => [c.clientId, optionalString(c.attributes?.resource_url)])).toEqual([[SECOND_CLIENT, baseOf('healthlake')]])
  })

  it.serial('deleting a server deletes its resource client', async () => {
    fake.admin.clients.find = async (query) => {
      const clients = [
        { id: 'kc-fhir', clientId: 'fhir-resource-server', enabled: true, attributes: { resource_url: baseOf('hapi-fhir-server') } },
        { id: 'kc-second', clientId: SECOND_CLIENT, enabled: true, attributes: { resource_url: baseOf('healthlake') } },
      ]
      return query?.clientId === undefined ? clients : clients.filter((c) => c.clientId === query.clientId)
    }

    const res = await send('DELETE', '/fhir-servers/healthlake')

    expect(res.status).toBe(200)
    expect(fake.deleted).toEqual(['kc-second'])
    expect(fake.deleted).not.toContain('kc-fhir')
  })
})
