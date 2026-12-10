// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, mock } from 'bun:test'
import { mockLoggerModule } from './helpers/mock-logger'

mockLoggerModule()
mock.module('../src/lib/auth', () => ({
  validateToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
  validateAdminToken: mock(async () => ({ sub: 'u', realm_access: { roles: ['admin'] } })),
}))

const { adminAuditMonitoring } = await import('../src/routes/monitoring/admin-audit')
const { consentMonitoring } = await import('../src/routes/monitoring/consent')
const { oauthMonitoring } = await import('../src/routes/monitoring/oauth')

describe('the JSONL exports the monitoring dashboards download', () => {
  it.each([
    ['admin-audit', adminAuditMonitoring.endpoints],
    ['consent', consentMonitoring.endpoints],
    ['oauth', oauthMonitoring.endpoints],
  ])('%s answers its events as JSONL', async (name, endpoints) => {
    const res = await endpoints.handle(new Request(`http://localhost/monitoring/${name}/events/export`, { headers: { authorization: 'Bearer token' } }))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/x-jsonlines')
  })
})
