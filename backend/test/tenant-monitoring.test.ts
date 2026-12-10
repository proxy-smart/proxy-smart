// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, spyOn } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runInTenant } from '../src/lib/tenant-context'
import { releaseTenantScoped, tenantScoped } from '../src/lib/tenant-scoped'
import { randomSuffix, withDisposableDir } from './helpers/jsonl-log'
import { TestJournal } from './helpers/test-journal'
import { FhirHealthLogger } from '../src/lib/fhir-health-logger'

const ACME = { realm: 'acme', origin: 'https://acme.example.org' }
const GLOBEX = { realm: 'globex', origin: 'https://globex.example.org' }

class Counter {
  private value = 0
  disposed = false
  dispose(): void {
    this.disposed = true
  }
  bump(): number {
    this.value += 1
    return this.value
  }
  get count(): number {
    return this.value
  }
}

describe('tenantScoped', () => {
  it('is the deployment realm\'s instance outside a tenant and a separate one per tenant', async () => {
    const counter = tenantScoped(() => new Counter())
    expect(counter).toBeInstanceOf(Counter)
    expect(counter.bump()).toBe(1)
    expect(counter.bump()).toBe(2)
    expect(await runInTenant(ACME, async () => counter.bump())).toBe(1)
    expect(await runInTenant(ACME, async () => counter.bump())).toBe(2)
    expect(await runInTenant(GLOBEX, async () => counter.count)).toBe(0)
    expect(counter.count).toBe(2)
  })
})

describe('spies on a tenant-scoped instance', () => {
  it('replace the method for every realm until restored, then tenants get their own instance again', async () => {
    const counter = tenantScoped(() => new Counter())
    const spy = spyOn(counter, 'bump').mockImplementation(() => 42)
    expect(counter.bump()).toBe(42)
    expect(await runInTenant(ACME, async () => counter.bump())).toBe(42)
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
    expect(counter.bump()).toBe(1)
    expect(await runInTenant(ACME, async () => counter.bump())).toBe(1)
  })
})

describe('releasing a tenant', () => {
  it('disposes what the tenant held and starts it fresh on its next use', async () => {
    const made: Counter[] = []
    const counter = tenantScoped(() => {
      const instance = new Counter()
      made.push(instance)
      return instance
    })
    await runInTenant(ACME, async () => counter.bump())
    await runInTenant(GLOBEX, async () => counter.bump())
    releaseTenantScoped('acme')
    expect(made.map((instance) => instance.disposed)).toEqual([false, true, false])
    expect(await runInTenant(ACME, async () => counter.count)).toBe(0)
    expect(await runInTenant(GLOBEX, async () => counter.count)).toBe(1)
    expect(made).toHaveLength(4)
  })
})

describe('monitoring journals per tenant', () => {
  it('keeps each tenant in its own journal, log file and smaller ring buffer', async () => {
    await withDisposableDir(join(tmpdir(), `tenant-journal-${randomSuffix()}`), async (dir) => {
      const journal = tenantScoped(() => new TestJournal(dir))
      await journal.initialize()
      await journal.write({ kind: 'login', ok: true, clientId: 'deployment-app' })
      await runInTenant(ACME, async () => {
        await journal.initialize()
        for (let i = 0; i < 205; i++) await journal.write({ kind: 'login', ok: true, clientId: 'acme-app' })
      })

      expect(journal.find().map((event) => event.clientId)).toEqual(['deployment-app'])
      const acmeEvents = await runInTenant(ACME, async () => journal.find({ limit: 1000 }))
      expect(acmeEvents).toHaveLength(200)
      expect(acmeEvents.every((event) => event.clientId === 'acme-app')).toBe(true)
      expect(await runInTenant(GLOBEX, async () => journal.find())).toEqual([])
      expect(existsSync(join(dir, 'events.jsonl'))).toBe(true)
      expect(existsSync(join(dir, 'tenant.acme.unused', 'events.jsonl'))).toBe(true)
    })
  })
})

describe('FHIR health checks per tenant', () => {
  it('keeps a tenant\'s checks in its own log directory', async () => {
    await withDisposableDir(join(tmpdir(), `tenant-health-${randomSuffix()}`), async (dir) => {
      const health = tenantScoped(() => new FhirHealthLogger({ logDir: dir, servers: async () => [] }))
      await health.initialize()
      await runInTenant(ACME, async () => health.initialize())
      expect(existsSync(join(dir, 'tenant.acme.fhir-health'))).toBe(true)
      health.dispose()
    })
  })
})
