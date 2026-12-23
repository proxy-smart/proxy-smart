// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock } from 'bun:test'
import { mockFhirServerStore } from './helpers/fhir-server-store'

const updateServer = mock(async () => {
  throw new Error('updateServer must not run for a refused request')
})
const setServerSettings = mock(async (identifier: string, settings: Record<string, unknown>) => ({
  identifier, name: identifier, url: 'https://fhir.example.com/r4', metadata: { fhirVersion: 'R4', serverName: 'HAPI', supported: true }, lastUpdated: 0, ...settings,
}))

mock.module('@/lib/auth', () => ({ validateAdminToken: async () => ({ sub: 'admin' }) }))
mockFhirServerStore({
  addServer: mock(async () => null),
  updateServer,
  setServerSettings,
  deleteServer: mock(async () => {}),
  refreshServer: mock(async () => null),
  fhirResourceUrlFor: () => 'http://localhost/fhir/hapi/R4',
  getServerInfoByName: async (name: string) => (name === 'hapi' ? { identifier: 'hapi' } : null),
  ensureServersInitialized: async () => {},
  retryUnknownServers: async () => {},
  getAllServers: async () => [],
  publicServerName: () => 'FHIR Server',
})

const { fhirServersAdminRoutes } = await import('../src/routes/fhir-servers/admin')
const { registerUpstreamAuth } = await import('../src/lib/upstream-auth')

function put(serverId: string, url: string) {
  return fhirServersAdminRoutes.handle(new Request(`http://localhost/fhir-servers/${serverId}`, {
    method: 'PUT',
    headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  }))
}

describe('PUT /admin/fhir-servers/:server_id', () => {
  it('refuses to repoint a server at an internal address, as adding one does', async () => {
    const res = await put('hapi', 'http://169.254.169.254/latest/meta-data')
    expect(res.status).toBe(400)
    expect(updateServer).not.toHaveBeenCalled()
  })

  it('answers 404 for a server that does not exist instead of creating it', async () => {
    const res = await put('nope', 'https://fhir.example.com/r4')
    expect(res.status).toBe(404)
    expect(updateServer).not.toHaveBeenCalled()
  })
})

function patchSettings(serverId: string, settings: Record<string, unknown>) {
  return fhirServersAdminRoutes.handle(new Request(`http://localhost/fhir-servers/${serverId}/settings`, {
    method: 'PATCH',
    headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
    body: JSON.stringify(settings),
  }))
}

describe('PATCH /admin/fhir-servers/:server_id/settings upstreamAuth', () => {
  it.serial('refuses an upstream authentication no loaded extension registered', async () => {
    const res = await patchSettings('hapi', { upstreamAuth: 'missing' })
    expect(res.status).toBe(400)
    expect(setServerSettings).not.toHaveBeenCalled()
  })

  it.serial('assigns a registered one, and null forwards the caller token again', async () => {
    registerUpstreamAuth({ name: 'settings-test', authenticate: async ({ headers }) => headers })
    const assigned = await patchSettings('hapi', { upstreamAuth: 'settings-test' })
    expect(assigned.status).toBe(200)
    expect(setServerSettings).toHaveBeenLastCalledWith('hapi', { upstreamAuth: 'settings-test' })
    const cleared = await patchSettings('hapi', { upstreamAuth: null })
    expect(cleared.status).toBe(200)
    expect(setServerSettings).toHaveBeenLastCalledWith('hapi', { upstreamAuth: undefined })
  })
})
