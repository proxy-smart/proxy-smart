// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { applyEnv, overrideEnv, useTestEnv } from './helpers/test-env'

const dataDir = mkdtempSync(join(tmpdir(), 'fhir-server-optional-'))
const savedEnv = overrideEnv({ DATA_DIR: dataDir, FHIR_SERVER_BASE: undefined, KEYCLOAK_BASE_URL: undefined })

const probed: string[] = []
const realFhirUtils = await import('../src/lib/fhir-utils')
mock.module('@/lib/fhir-utils', () => ({
  ...realFhirUtils,
  getFHIRServerInfo: async (url: string) => {
    probed.push(url)
    return { fhirVersion: 'R4', serverName: 'HAPI FHIR', serverVersion: '8.6.5', supported: true }
  },
}))

const { config } = await import('../src/config')
const store = await import('../src/lib/fhir-server-store')
const { collectSystemStatus } = await import('../src/lib/system-status')
const { getDefaultFhirServer } = await import('../src/lib/fhir-server-store')
const { initializeFhirServers } = await import('../src/init/fhir-servers')
const { runInTenant } = await import('../src/lib/tenant-context')

afterAll(() => {
  applyEnv(savedEnv)
  rmSync(dataDir, { recursive: true, force: true })
})

describe('FHIR_SERVER_BASE', () => {
  describe('unset', () => {
    useTestEnv({ FHIR_SERVER_BASE: undefined })
    it.serial('configures no FHIR server', () => {
      expect(config.fhir.serverBases).toEqual([])
    })
  })

  describe('empty', () => {
    useTestEnv({ FHIR_SERVER_BASE: ' , ' })
    it.serial('configures no FHIR server', () => {
      expect(config.fhir.serverBases).toEqual([])
    })
  })

  describe('set', () => {
    useTestEnv({ FHIR_SERVER_BASE: 'http://a.test/fhir, http://b.test/fhir' })
    it.serial('lists every base', () => {
      expect(config.fhir.serverBases).toEqual(['http://a.test/fhir', 'http://b.test/fhir'])
    })
  })
})

describe('a deployment that starts with no FHIR server', () => {
  it.serial('starts, discovers no server and probes nothing', async () => {
    await initializeFhirServers()
    expect(await store.getAllServers()).toEqual([])
    expect(probed).toEqual([])
  })

  it.serial('reports FHIR as not configured, and the system as healthy', async () => {
    const status = await collectSystemStatus(true)
    expect(status.fhir).toEqual({ status: 'not_configured', totalServers: 0, healthyServers: 0, servers: [] })
    expect(status.overall).toBe('healthy')
  })

  it.serial('has no default server to mint SMART Health Links against', async () => {
    expect(await getDefaultFhirServer()).toBeNull()
  })

  it.serial('reports a server registered through the admin API', async () => {
    const added = await store.addServer('http://registered.test/fhir')
    const status = await collectSystemStatus(true)
    expect(status.fhir.totalServers).toBe(1)
    expect(status.fhir.servers[0]).toMatchObject({ name: added.identifier, url: 'http://registered.test/fhir', status: 'healthy' })
    expect(await getDefaultFhirServer()).toMatchObject({ url: 'http://registered.test/fhir', identifier: added.identifier })
  })

  it.serial('keeps a tenant host from reading the deployment\'s cached status, and says its operator controls are elsewhere', async () => {
    const deployment = await collectSystemStatus(true)
    expect(deployment).toMatchObject({ operatorControls: true, fhir: { totalServers: 1 } })
    const tenant = await runInTenant({ realm: 'acme', origin: 'https://acme.example.org' }, () => collectSystemStatus())
    expect(tenant).toMatchObject({ operatorControls: false, fhir: { totalServers: 0 } })
    expect(await collectSystemStatus()).toBe(deployment)
  })
})
