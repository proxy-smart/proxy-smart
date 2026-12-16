// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { applyEnv, overrideEnv } from './helpers/test-env'
import { z } from 'zod'

const PersistedServers = z.object({ servers: z.object({ hapi: z.unknown() }) })

const ENV_SERVER = 'http://hapi.test/fhir'
const MOVED_SERVER = 'http://hapi-moved.test/fhir'
const dataDir = mkdtempSync(join(tmpdir(), 'fhir-server-store-'))
const savedEnv = overrideEnv({ DATA_DIR: dataDir, FHIR_SERVER_BASE: ENV_SERVER })

writeFileSync(join(dataDir, 'fhir-servers.json'), JSON.stringify({
  servers: { hapi: { url: ENV_SERVER, name: 'Renamed HAPI', strictCapabilities: true, mcpEnabled: true, organizationIds: ['org-1'] } },
}))

const realFhirUtils = await import('../src/lib/fhir-utils')
mock.module('@/lib/fhir-utils', () => ({
  ...realFhirUtils,
  UNKNOWN_SERVER_NAME: 'Unknown FHIR Server',
  getFHIRServerInfo: async () => ({ fhirVersion: 'R4', serverName: 'HAPI FHIR', supported: true }),
  getServerIdentifier: () => 'hapi',
  clearMetadataCache: () => {},
}))

const store = await import('../src/lib/fhir-server-store')

afterAll(() => {
  applyEnv(savedEnv)
  rmSync(dataDir, { recursive: true, force: true })
})

function persisted(): unknown {
  return PersistedServers.parse(JSON.parse(readFileSync(join(dataDir, 'fhir-servers.json'), 'utf-8'))).servers.hapi
}

describe('settings an admin saved on an env-configured FHIR server', () => {
  it('survive a restart and a later URL edit', async () => {
    const restored = await store.getServerInfoByName('hapi')
    expect(restored).toMatchObject({ name: 'Renamed HAPI', strictCapabilities: true, organizationIds: ['org-1'] })

    const moved = await store.updateServer('hapi', MOVED_SERVER, 'Moved HAPI', ['org-1'])
    expect(moved).toMatchObject({ url: MOVED_SERVER, strictCapabilities: true })
    expect(persisted()).toMatchObject({ url: MOVED_SERVER, strictCapabilities: true })
  })

  it('keeps a server out of the brand bundle once an admin unlists it, across a restart', async () => {
    await store.setServerSettings('hapi', { listedInBrandBundle: false })
    expect(persisted()).toMatchObject({ listedInBrandBundle: false, strictCapabilities: true })
    expect(await store.getServerInfoByName('hapi')).toMatchObject({ listedInBrandBundle: false })
    await store.setServerSettings('hapi', { listedInBrandBundle: true })
    expect(persisted()).toMatchObject({ listedInBrandBundle: true })
  })

  it('drops a setting the proxy no longer has', async () => {
    expect(await store.getServerInfoByName('hapi')).not.toHaveProperty('mcpEnabled')
    expect(persisted()).not.toHaveProperty('mcpEnabled')
  })
})
