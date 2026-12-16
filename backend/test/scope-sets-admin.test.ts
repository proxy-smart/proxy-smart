// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { z } from 'zod'
import { scopeSetsAdminRoutes } from '../src/routes/admin/scope-sets'
import { AdminConfigStore } from '../src/lib/admin-config-store'
import { jsonBody } from './helpers/http'
import { ErrorBody } from './helpers/error-body'

const ScopeSet = z.object({ id: z.string(), name: z.string() })
const StoredSets = z.object({ sets: z.array(ScopeSet) })

const call = (method: string, path: string, body?: unknown) =>
  scopeSetsAdminRoutes.handle(new Request(`http://localhost/scope-sets${path}`, {
    method,
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))

describe('admin scope sets', () => {
  it('answers 404 to a read, an update and a delete of a set that is not there', async () => {
    const read = await call('GET', '/no-such-set')
    expect(read.status).toBe(404)
    expect(typeof (await jsonBody(read, ErrorBody)).error).toBe('string')
    expect((await call('PUT', '/no-such-set', { name: 'renamed' })).status).toBe(404)
    expect((await call('DELETE', '/no-such-set')).status).toBe(404)
  })

  it('keeps a set in the shared admin config store, where another task reads it', async () => {
    const created = await jsonBody(await call('POST', '/', { name: 'Clinician read', scopes: ['user/*.rs'] }), ScopeSet)
    try {
      const otherTask = new AdminConfigStore()
      const stored = await otherTask.reload('scope-set-collection', {}, (_defaults, raw) => raw ?? {})
      expect(StoredSets.parse(stored).sets).toContainEqual({ id: created.id, name: 'Clinician read' })

      const renamed = await call('PUT', `/${created.id}`, { name: 'Clinician read-only' })
      expect(await renamed.json()).toMatchObject({ id: created.id, name: 'Clinician read-only' })
      expect(await (await call('GET', `/${created.id}`)).json()).toMatchObject({ name: 'Clinician read-only' })
    } finally {
      expect((await call('DELETE', `/${created.id}`)).status).toBe(200)
    }
    expect((await call('GET', `/${created.id}`)).status).toBe(404)
  })
})
