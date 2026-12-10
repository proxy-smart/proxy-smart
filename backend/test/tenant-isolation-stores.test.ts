// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterAll } from 'bun:test'
import { config } from '../src/config'
import { AdminConfigStore, type AdminConfigBackend, type AdminConfigValue } from '../src/lib/admin-config-store'
import { currentFhirServerStore, type FHIRServerInfo } from '../src/lib/fhir-server-store'
import { mtlsStore } from '../src/lib/mtls-store'
import { runInTenant } from '../src/lib/tenant-context'

const ACME = { realm: 'acme', origin: 'https://acme.example.org' }
const GLOBEX = { realm: 'globex', origin: 'https://globex.example.org' }

class KeyedMemoryBackend implements AdminConfigBackend {
  readonly rows = new Map<string, AdminConfigValue>()
  async load(key: string): Promise<AdminConfigValue | null> { return this.rows.get(key) ?? null }
  async store(key: string, value: AdminConfigValue): Promise<void> { this.rows.set(key, value) }
}

const NO_SETS: { sets: unknown } = { sets: null }
const readSets = (defaults: { sets: unknown }, raw: AdminConfigValue | null) => ({ sets: raw?.sets ?? defaults.sets })

const server = (identifier: string): FHIRServerInfo => ({
  name: identifier,
  url: `https://${identifier}.example.org/fhir`,
  identifier,
  metadata: { fhirVersion: '4.0.1', serverName: identifier, supported: true },
  lastUpdated: 0,
})

const savedEnv = { bases: process.env.FHIR_SERVER_BASE, mtls: process.env.UPSTREAM_MTLS_HOSTS }
afterAll(() => {
  for (const [name, value] of [['FHIR_SERVER_BASE', savedEnv.bases], ['UPSTREAM_MTLS_HOSTS', savedEnv.mtls]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('tenant isolation of shared stores', () => {
  it('keeps admin settings per tenant and the deployment realm on its bare keys', async () => {
    const backend = new KeyedMemoryBackend()
    const store = new AdminConfigStore(backend)
    await store.set('scope-set-collection', { sets: ['deployment'] })
    await runInTenant(ACME, () => store.set('scope-set-collection', { sets: ['acme'] }))

    expect([...backend.rows.keys()].sort()).toEqual(['scope-set-collection', 'tenant.acme.scope-set-collection'])
    expect(await runInTenant(ACME, () => store.reload('scope-set-collection', NO_SETS, readSets))).toEqual({ sets: ['acme'] })
    expect(await runInTenant(GLOBEX, () => store.reload('scope-set-collection', NO_SETS, readSets))).toEqual({ sets: null })
  })

  it('keeps mTLS settings of a repeated server id per tenant', async () => {
    await runInTenant(ACME, () => mtlsStore.updateConfig('server-0', { enabled: true, clientCert: 'acme-cert' }))
    await runInTenant(GLOBEX, () => mtlsStore.updateConfig('server-0', { enabled: false }))

    expect((await runInTenant(ACME, () => mtlsStore.getConfig('server-0')))?.clientCert).toBe('acme-cert')
    expect((await runInTenant(GLOBEX, () => mtlsStore.getConfig('server-0')))?.clientCert).toBeUndefined()
    expect((await runInTenant(GLOBEX, () => mtlsStore.listConfigs())).map((c) => c.serverId)).toEqual(['server-0'])
    expect(await mtlsStore.getConfig('server-0')).toBeNull()
  })

  it('gives each tenant its own FHIR server registry', () => {
    runInTenant(ACME, () => currentFhirServerStore().addServer('server-0', server('acme')))
    expect(runInTenant(ACME, () => currentFhirServerStore().getServerByName('server-0'))?.url).toBe('https://acme.example.org/fhir')
    expect(runInTenant(GLOBEX, () => currentFhirServerStore().getServerByName('server-0'))).toBeNull()
    expect(currentFhirServerStore().getServerByName('server-0')?.url).not.toBe('https://acme.example.org/fhir')
  })

  it('keeps the deployment FHIR servers and internal mTLS identity out of tenants', () => {
    process.env.FHIR_SERVER_BASE = 'http://hapi:8080/fhir'
    process.env.UPSTREAM_MTLS_HOSTS = 'hapi.internal'
    expect(config.fhir.serverBases).toEqual(['http://hapi:8080/fhir'])
    runInTenant(ACME, () => {
      expect(config.fhir.serverBases).toEqual([])
      expect(config.upstreamTls.hosts).toEqual([])
    })
  })
})
