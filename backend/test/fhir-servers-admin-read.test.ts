// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock } from 'bun:test'
import { z } from 'zod'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { jsonBody } from './helpers/http'

const HAPI = {
  identifier: 'hapi',
  name: 'HAPI FHIR',
  url: 'http://hapi-fhir:8080/fhir',
  metadata: { fhirVersion: 'R4', serverName: 'HAPI FHIR', serverVersion: '8.6.5', supported: true },
  lastUpdated: 0,
  organizationIds: ['org-1'],
  upstreamAuth: 'signer',
}

mock.module('@/lib/auth', () => ({ validateAdminToken: async () => ({ sub: 'admin' }) }))
mockFhirServerStore({
  DEFAULT_PUBLIC_SERVER_NAME: 'FHIR Server',
  publicServerName: () => 'FHIR Server',
  ensureServersInitialized: async () => {},
  retryUnknownServers: async () => {},
  getAllServers: async () => [HAPI],
  getServerInfoByName: async (name: string) => (name === 'hapi' ? HAPI : null),
  fhirResourceUrlFor: () => 'http://localhost/proxy-smart-backend/hapi/R4',
  addServer: mock(async () => null),
  updateServer: mock(async () => null),
  deleteServer: mock(async () => {}),
  refreshServer: mock(async () => null),
})

const { fhirServersAdminRoutes } = await import('../src/routes/fhir-servers/admin')
const { serverDiscoveryRoutes } = await import('../src/routes/fhir-servers/discovery')
const { registerUpstreamAuth, unregisterUpstreamAuth } = await import('../src/lib/upstream-auth')

const get = (path: string) =>
  fhirServersAdminRoutes.handle(new Request(`http://localhost${path}`, { headers: { authorization: 'Bearer admin-token' } }))

describe('GET /admin/fhir-servers', () => {
  it('gives an admin the upstream address, software and public name of every server', async () => {
    const res = await get('/fhir-servers')
    expect(res.status).toBe(200)
    const body = await jsonBody(res, z.object({ totalServers: z.number(), servers: z.array(z.record(z.string(), z.unknown())) }))
    expect(body.totalServers).toBe(1)
    expect(body.servers[0]).toMatchObject({
      id: 'hapi', url: HAPI.url, serverName: 'HAPI FHIR', serverVersion: '8.6.5', publicName: 'FHIR Server',
    })
  })

  it.serial('names the registered upstream authentications to an admin, never in public discovery', async () => {
    const options = async () => (await jsonBody(await get('/fhir-servers'), z.object({ upstreamAuthOptions: z.array(z.string()) }))).upstreamAuthOptions
    expect(await options()).not.toContain('read-test')
    registerUpstreamAuth({ name: 'read-test', authenticate: async ({ headers }) => headers })
    try {
      expect(await options()).toContain('read-test')
      const discovery = await serverDiscoveryRoutes.handle(new Request('http://localhost/fhir-servers'))
      expect(discovery.status).toBe(200)
      expect(await discovery.json()).not.toHaveProperty('upstreamAuthOptions')
    } finally {
      unregisterUpstreamAuth('read-test')
    }
  })

  it('keeps the upstream address, organization assignments and upstream authentication to the admin routes', async () => {
    const list = z.object({ servers: z.array(z.record(z.string(), z.unknown())) })
    const publicly = async (path: string) => serverDiscoveryRoutes.handle(new Request(`http://localhost${path}`))
    const administered = { url: HAPI.url, organizationIds: ['org-1'], upstreamAuth: 'signer' }
    expect((await jsonBody(await get('/fhir-servers'), list)).servers[0]).toMatchObject(administered)
    expect(await (await get('/fhir-servers/hapi')).json()).toMatchObject(administered)
    const discovered = [
      ...(await jsonBody(await publicly('/fhir-servers'), list)).servers,
      await jsonBody(await publicly('/fhir-servers/hapi'), z.record(z.string(), z.unknown())),
    ]
    expect(discovered).toHaveLength(2)
    for (const server of discovered) {
      expect(server).toMatchObject({ name: HAPI.name, publicName: 'FHIR Server', fhirVersion: 'R4' })
      for (const field of Object.keys(administered)) expect(server).not.toHaveProperty(field)
    }
  })

  it('gives an admin one server in the same shape, and 404 for an unknown one', async () => {
    const res = await get('/fhir-servers/hapi')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ url: HAPI.url, serverVersion: '8.6.5', publicName: 'FHIR Server' })
    expect((await get('/fhir-servers/nope')).status).toBe(404)
  })
})
