// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Elysia } from 'elysia'
import type { ConsentMapping } from '../src/lib/consent/pcf-mapper'
import type { MigrationReport, MigrationServer } from '../src/lib/consent/pcf-migration'
import type { ConsentKind } from '../src/schemas/consent'

mock.module('../src/lib/auth', () => ({
  validateToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
  validateAdminToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
}))

const invalidated: (string | null)[] = []
const consentModule = await import('../src/lib/consent')
mock.module('../src/lib/consent', () => ({
  ...consentModule,
  invalidateConsent: async (patientId: string | null) => { invalidated.push(patientId) },
}))

const SERVER: MigrationServer = { name: 'hapi', url: 'http://hapi:8080/fhir' }
const rewrite: ConsentMapping = { reference: 'Consent/grant', outcome: 'rewrite', changes: ['provision.type: permit → deny'], problems: [], mapped: { resourceType: 'Consent', status: 'active', scope: {}, category: [] } }
const current: ConsentMapping = { reference: 'Consent/seeded', outcome: 'current', changes: [], problems: [] }
const runs: { server: MigrationServer; kinds?: readonly ConsentKind[]; apply: boolean }[] = []

const migrationModule = await import('../src/lib/consent/pcf-migration')
mock.module('../src/lib/consent/pcf-migration', () => ({
  ...migrationModule,
  migrationServer: async (name?: string) => (!name || name === SERVER.name ? SERVER : undefined),
  migrateServerConsents: async (server: MigrationServer, options: { kinds?: readonly ConsentKind[]; apply: boolean }) => {
    runs.push({ server, ...options })
    const report: MigrationReport = { mappings: [rewrite, current], written: options.apply ? [rewrite.reference] : [], failed: [] }
    return { server, apply: options.apply, report }
  },
}))

const { consentAdminRoutes } = await import('../src/routes/admin/consent')
const app = new Elysia().use(consentAdminRoutes)
const post = (body: unknown) => app.handle(new Request('http://localhost/consent/migrate-pcf', {
  method: 'POST',
  headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}))

const KIND: ConsentKind = { category: { system: 'https://example.org/consent-category', code: 'onboarding' }, policyUri: 'https://example.org/privacy' }

describe('mapping stored Consents through the admin API', () => {
  beforeEach(() => {
    runs.length = 0
    invalidated.length = 0
  })

  it('reports what it would change and writes nothing without apply', async () => {
    const res = await post({ kinds: [KIND] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      server: SERVER,
      apply: false,
      totals: { rewrite: 1, current: 1, refused: 0, unsupported: 0, ignored: 0 },
      mappings: [
        { reference: 'Consent/grant', outcome: 'rewrite', changes: ['provision.type: permit → deny'], problems: [] },
        { reference: 'Consent/seeded', outcome: 'current', changes: [], problems: [] },
      ],
      written: [],
      failed: [],
    })
    expect(runs).toEqual([{ server: SERVER, kinds: [KIND], apply: false }])
    expect(invalidated).toEqual([])
  })

  it('writes with apply and drops the cached decisions', async () => {
    const res = await post({ server: 'hapi', apply: true })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ apply: true, written: ['Consent/grant'] })
    expect(runs).toEqual([{ server: SERVER, kinds: undefined, apply: true }])
    expect(invalidated).toEqual([null])
  })

  it('answers 404 for a server that is not registered', async () => {
    const res = await post({ server: 'nowhere', apply: true })
    expect(res.status).toBe(404)
    expect(runs).toEqual([])
  })

  it('refuses a kind without a category', async () => {
    const res = await post({ kinds: [{ policyUri: 'https://example.org/privacy' }] })
    expect(res.status).toBe(422)
    expect(runs).toEqual([])
  })
})
