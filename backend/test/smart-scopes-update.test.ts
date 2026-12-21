// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { Elysia } from 'elysia'
import { jsonBody } from './helpers/http'
import { ErrorBody } from './helpers/error-body'

mock.module('../src/lib/auth', () => ({
  validateToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
  validateAdminToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
}))

const stored = {
  id: 'img',
  name: 'patient/ImagingStudy.rs',
  description: 'old wording',
  protocol: 'openid-connect',
  attributes: {
    'include.in.token.scope': 'true',
    'display.on.consent.screen': 'true',
    'consent.screen.text': 'old wording',
    'gui.order': '7',
  },
  protocolMappers: [{ name: 'audience' }],
}

let written: unknown[] = []

const fakeAdmin = {
  clientScopes: {
    findOne: async ({ id }: { id: string }) => (id === stored.id ? structuredClone(stored) : undefined),
    update: async (_where: { id: string }, rep: unknown) => { written.push(rep) },
  },
}

mock.module('../src/lib/keycloak-plugin', () => ({
  keycloakPlugin: new Elysia({ name: 'kc-stub' }).decorate('getAdmin', async () => fakeAdmin),
}))

const { smartScopesRoutes } = await import('../src/routes/admin/smart-scopes')

const app = new Elysia().use(smartScopesRoutes)
const put = (id: string, body: unknown) =>
  app.handle(new Request(`http://localhost/smart-scopes/${id}`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }))

describe('updating a SMART scope\'s wording', () => {
  beforeEach(() => { written = [] })

  it('changes the description and consent text and keeps everything else Keycloak holds', async () => {
    const res = await put('img', { description: 'Read and search the patient\'s imaging studies' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 'img', name: 'patient/ImagingStudy.rs', description: 'Read and search the patient\'s imaging studies' })
    expect(written).toEqual([{
      ...stored,
      description: 'Read and search the patient\'s imaging studies',
      attributes: { ...stored.attributes, 'consent.screen.text': 'Read and search the patient\'s imaging studies' },
    }])
  })

  it('answers 404 for a scope that is not there and writes nothing', async () => {
    const res = await put('missing', { description: 'x' })
    expect(res.status).toBe(404)
    expect(typeof (await jsonBody(res, ErrorBody)).error).toBe('string')
    expect(written).toEqual([])
  })

  it('refuses an empty description', async () => {
    expect((await put('img', { description: '' })).status).toBe(422)
    expect(written).toEqual([])
  })
})
