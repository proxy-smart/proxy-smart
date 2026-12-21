// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { mockLoggerModule } from './helpers/mock-logger'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { omitTestEnv, useTestEnv } from './helpers/test-env'

mockLoggerModule()

const APP_ORIGIN = 'https://app.example'
const kc = fakeKcAdmin()
let releaseRefresh = () => {}
const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
const listAll = kc.admin.clients.find
kc.admin.clients.find = async (query) => {
  if (query?.clientId !== undefined) return listAll(query)
  await refreshGate
  return kc.created
}
mockKcAdminFactory(async () => kc.admin)

const { createApp } = await import('../src/app-factory')
const app = createApp()

function tokenPreflight(): Promise<Response> {
  return app.handle(new Request('http://localhost/auth/token', {
    method: 'OPTIONS',
    headers: { Origin: APP_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Content-Type' },
  }))
}

describe('CORS right after dynamic registration', () => {
  useTestEnv(omitTestEnv('KEYCLOAK_PUBLIC_URL', 'SMART_LAUNCH_SECRET', 'FHIR_BASE_URL', 'PROXY_NAME'))

  it('lets the token endpoint answer the new client origin before the background refresh finishes', async () => {
    const registered = await app.handle(new Request('http://localhost/auth/register', {
      method: 'POST',
      headers: { Origin: APP_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Browser app', redirect_uris: [`${APP_ORIGIN}/cb`], token_endpoint_auth_method: 'none' }),
    }))
    expect(registered.status).toBe(201)

    expect((await tokenPreflight()).headers.get('access-control-allow-origin')).toBe(APP_ORIGIN)

    releaseRefresh()
    await Bun.sleep(0)
    expect((await tokenPreflight()).headers.get('access-control-allow-origin')).toBe(APP_ORIGIN)
  })
})
