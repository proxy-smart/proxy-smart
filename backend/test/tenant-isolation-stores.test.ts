// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterAll } from 'bun:test'
import { config } from '../src/config'
import { AdminConfigStore, type AdminConfigBackend, type AdminConfigValue } from '../src/lib/admin-config-store'
import { currentFhirServerStore, type FHIRServerInfo } from '../src/lib/fhir-server-store'
import { mtlsStore } from '../src/lib/mtls-store'
import { runInTenant } from '../src/lib/tenant-context'
import { MemoryAppStateBackend, TenantScopedAppStateBackend, type AppStateRecord } from '../src/lib/app-state/store'
import { ShlSessionStore } from '../src/lib/shl/session-store'
import { SqliteShlBackend } from '../src/lib/shl/sqlite-backend'
import type { ShlSession } from '../src/lib/shl/session'
import { join } from 'path'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { launchContextStore } from '../src/lib/launch-context-store'
import { createClientConfigCache } from '../src/lib/smart-client-config-cache'
import { consentCache } from '../src/lib/consent/consent-cache'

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

const savedEnv = { bases: process.env.FHIR_SERVER_BASE, mtls: process.env.UPSTREAM_MTLS_HOSTS, pacs: process.env.DICOMWEB_BASE_URL, pacsAuth: process.env.DICOMWEB_UPSTREAM_AUTH }
afterAll(() => {
  for (const [name, value] of [['FHIR_SERVER_BASE', savedEnv.bases], ['UPSTREAM_MTLS_HOSTS', savedEnv.mtls], ['DICOMWEB_BASE_URL', savedEnv.pacs], ['DICOMWEB_UPSTREAM_AUTH', savedEnv.pacsAuth]] as const) {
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

  it('keeps app state for a repeated subject and state code per tenant', async () => {
    const backend = new TenantScopedAppStateBackend(new MemoryAppStateBackend())
    const record = (id: string, note: string): AppStateRecord => ({
      id, version: 1, stateCode: 'https://app.example/settings', subject: 'Patient/123', clientId: 'growth-chart',
      resource: { resourceType: 'Basic', id, code: { coding: [{ system: 'https://app.example', code: 'settings' }] }, extension: [{ url: 'note', valueString: note }] },
    })
    await runInTenant(ACME, () => backend.insert(record('a1', 'acme'), 10))

    const query = { stateCode: 'https://app.example/settings', subject: 'Patient/123' }
    expect((await runInTenant(ACME, () => backend.search(query))).map((r) => r.id)).toEqual(['a1'])
    expect(await runInTenant(GLOBEX, () => backend.search(query))).toEqual([])
    expect(await runInTenant(GLOBEX, () => backend.get('a1'))).toBeNull()
    expect(await runInTenant(GLOBEX, () => backend.remove('a1', 1))).toBe(false)
    expect((await runInTenant(ACME, () => backend.get('a1')))?.stateCode).toBe('https://app.example/settings')
  })

  it('opens a Smart Health Link only in the tenant that issued it', async () => {
    const store = new ShlSessionStore(new SqliteShlBackend(join(tmpdir(), `shl-tenant-${randomUUID()}.sqlite`), { purgeIntervalMs: 0 }))
    const session: ShlSession = {
      shl: { url: 'u', key: 'k' }, jwe: 'jwe', sessionToken: 'tok-1', patientId: 'patient-1',
      fhirServerUrl: 'https://fhir.test/fhir', expiresAt: Date.now() + 3_600_000, verifiedOnly: false, accessCount: 0,
    }
    await runInTenant(ACME, () => store.set('link-1', session))

    expect((await runInTenant(ACME, () => store.get('link-1')))?.sessionToken).toBe('tok-1')
    expect((await runInTenant(ACME, () => store.getByToken('tok-1')))?.id).toBe('link-1')
    expect(await runInTenant(GLOBEX, () => store.get('link-1'))).toBeUndefined()
    expect(await runInTenant(GLOBEX, () => store.getByToken('tok-1'))).toBeUndefined()
    expect(await store.get('link-1')).toBeUndefined()
    store.dispose()
  })

  it('finds a launch session only in the tenant that created it', async () => {
    const session = { clientRedirectUri: 'https://app.example/cb', clientState: 's', clientId: 'growth-chart', scope: 'launch', patient: 'Patient/9', authCodeHash: 'code-hash-9', createdAt: Date.now() }
    await runInTenant(ACME, () => launchContextStore.set('launch-1', session))

    expect((await runInTenant(ACME, () => launchContextStore.get('launch-1')))?.patient).toBe('Patient/9')
    expect(await runInTenant(GLOBEX, () => launchContextStore.get('launch-1'))).toBeNull()
    expect(await launchContextStore.get('launch-1')).toBeNull()
    expect(await launchContextStore.get('tenant.acme.launch-1')).toBeNull()
    expect(await runInTenant(GLOBEX, () => launchContextStore.update('launch-1', { patient: 'Patient/1' }))).toBe(false)
    expect(await runInTenant(GLOBEX, () => launchContextStore.findByAuthCode('code-hash-9'))).toBeNull()
    expect((await runInTenant(ACME, () => launchContextStore.findByAuthCode('code-hash-9')))?.[0]).toBe('launch-1')
    await runInTenant(ACME, () => launchContextStore.delete('launch-1'))
  })

  it('keeps cached consent decisions for a repeated server, patient and client per tenant', () => {
    const key = { serverName: 'hapi-fhir-server', patientId: '1', clientId: 'growth-chart' }
    const permit = [{ resourceType: 'Consent' as const, status: 'active' as const, scope: {}, category: [] }]
    runInTenant(ACME, () => consentCache.set(key, permit, 60_000))

    expect(runInTenant(ACME, () => consentCache.get(key))).toEqual(permit)
    expect(runInTenant(GLOBEX, () => consentCache.get(key))).toBeNull()
    expect(consentCache.get(key)).toBeNull()
    runInTenant(ACME, () => consentCache.invalidateServer('hapi-fhir-server'))
    expect(runInTenant(ACME, () => consentCache.get(key))).toBeNull()
  })

  it('answers each tenant with its own client redirect URIs', async () => {
    const cache = createClientConfigCache(async () => ({ status: 'found', config: { redirectUris: [`https://${config.keycloak.realm}.app/cb`] } }))
    expect((await runInTenant(ACME, () => cache.getSmartClientConfig('growth-chart'))).redirectUris).toEqual(['https://acme.app/cb'])
    expect((await runInTenant(GLOBEX, () => cache.getSmartClientConfig('growth-chart'))).redirectUris).toEqual(['https://globex.app/cb'])
  })

  it('gives each tenant its own FHIR server registry', () => {
    runInTenant(ACME, () => currentFhirServerStore().addServer('server-0', server('acme')))
    expect(runInTenant(ACME, () => currentFhirServerStore().getServerByName('server-0'))?.url).toBe('https://acme.example.org/fhir')
    expect(runInTenant(GLOBEX, () => currentFhirServerStore().getServerByName('server-0'))).toBeNull()
    expect(currentFhirServerStore().getServerByName('server-0')?.url).not.toBe('https://acme.example.org/fhir')
  })

  it('keeps the deployment FHIR servers, PACS and internal mTLS identity out of tenants', () => {
    process.env.FHIR_SERVER_BASE = 'http://hapi:8080/fhir'
    process.env.UPSTREAM_MTLS_HOSTS = 'hapi.internal'
    process.env.DICOMWEB_BASE_URL = 'http://orthanc:8042/dicom-web'
    process.env.DICOMWEB_UPSTREAM_AUTH = 'Basic cGxhdGZvcm06c2VjcmV0'
    expect(config.fhir.serverBases).toEqual(['http://hapi:8080/fhir'])
    runInTenant(ACME, () => {
      expect(config.fhir.serverBases).toEqual([])
      expect(config.upstreamTls.hosts).toEqual([])
      expect(config.dicomweb.baseUrl).toBeNull()
      expect(config.dicomweb.upstreamAuth).toBeNull()
    })
  })
})
