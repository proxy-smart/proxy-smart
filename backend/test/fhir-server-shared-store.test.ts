// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, mock, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { applyEnv, overrideEnv } from './helpers/test-env'
import { MemoryAdminConfigBackend } from './helpers/memory-admin-config'

const dataDir = mkdtempSync(join(tmpdir(), 'fhir-server-shared-store-'))
const savedEnv = overrideEnv({ DATA_DIR: dataDir, FHIR_SERVER_BASE: '' })

const realFhirUtils = await import('../src/lib/fhir-utils')
mock.module('@/lib/fhir-utils', () => ({
  ...realFhirUtils,
  getFHIRServerInfo: async () => ({ fhirVersion: 'R4', serverName: 'HAPI FHIR', supported: true }),
  getServerIdentifier: (_metadata: unknown, url: string) => new URL(url).hostname.split('.')[0],
  clearMetadataCache: () => {},
}))

const shared = new MemoryAdminConfigBackend()
shared.values.set('fhir-servers', { servers: { saved: { url: 'http://saved.test/fhir', name: 'Saved Server' } } })
const { AdminConfigStore } = await import('../src/lib/admin-config-store')
mock.module('@/lib/admin-config-store', () => ({ AdminConfigStore, adminConfigStore: new AdminConfigStore(shared) }))

const store = await import('../src/lib/fhir-server-store')

const savedOnOtherTask = async () => (await shared.load('fhir-servers'))?.servers

/** Another task's write lands in the shared table directly. */
async function changeOnOtherTask(update: (servers: Record<string, unknown>) => void): Promise<void> {
  const stored = (await shared.load('fhir-servers'))?.servers
  const servers: Record<string, unknown> = stored && typeof stored === 'object' ? { ...stored } : {}
  update(servers)
  await shared.store('fhir-servers', { servers })
}

const afterSyncInterval = () => setSystemTime(new Date(Date.now() + 60_000))

afterAll(() => {
  setSystemTime()
  applyEnv(savedEnv)
  rmSync(dataDir, { recursive: true, force: true })
})

describe('FHIR servers added through the admin API', () => {
  it('are kept in the shared store, next to the ones already there, where another task reads them', async () => {
    const added = await store.addServer('http://added.test/fhir', 'Added Server')
    expect(await savedOnOtherTask()).toMatchObject({
      saved: { url: 'http://saved.test/fhir', name: 'Saved Server' },
      [added.identifier]: { url: 'http://added.test/fhir', name: 'Added Server' },
    })
  })

  it('show up here when another task added one', async () => {
    await changeOnOtherTask((servers) => { servers.elsewhere = { url: 'http://elsewhere.test/fhir', name: 'Elsewhere' } })
    afterSyncInterval()
    expect(await store.getServerInfoByName('elsewhere')).toMatchObject({ url: 'http://elsewhere.test/fhir', name: 'Elsewhere' })
  })

  it('stop being served here once another task removed or changed them', async () => {
    await changeOnOtherTask((servers) => {
      delete servers.elsewhere
      servers.saved = { url: 'http://saved.test/fhir', name: 'Saved Renamed', strictCapabilities: true }
    })
    afterSyncInterval()
    const servers = await store.getAllServers()
    expect(servers.map((s) => s.identifier)).not.toContain('elsewhere')
    expect(servers.find((s) => s.identifier === 'saved')).toMatchObject({ name: 'Saved Renamed', strictCapabilities: true })
  })

  it('keep a server another task added while this one saves a setting', async () => {
    await changeOnOtherTask((servers) => { servers.late = { url: 'http://late.test/fhir' } })
    await store.setServerSettings('saved', { strictCapabilities: false })
    expect(await savedOnOtherTask()).toHaveProperty('late')
  })
})
