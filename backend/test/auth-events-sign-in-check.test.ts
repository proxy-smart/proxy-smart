// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock } from 'bun:test'
import { useTestEnv } from './helpers/test-env'
import { jsonResponse } from './helpers/fake-fetch'
import { logsSubdir, withDisposableDir } from './helpers/jsonl-log'

const CHECK_ASSERTION = 'sign-in-check.0b8e3c1e-0000-4000-8000-000000000001'
const USER_ASSERTION = '0b8e3c1e-0000-4000-8000-000000000002'

const codeRedemption = (id: string, error: string, assertionId: string) => ({
  id,
  time: Date.now(),
  type: 'CODE_TO_TOKEN_ERROR',
  clientId: 'dicom-viewer',
  ipAddress: '127.0.0.1',
  error,
  details: { grant_type: 'authorization_code', client_auth_method: 'federated-jwt', client_assertion_id: assertionId },
})

mock.module('@/lib/kc-admin-factory', () => ({
  getAdminClient: async () => null,
  invalidateAdminToken: () => {},
  resetAdminClient: () => {},
  serviceAccountAdminFetch: async () => jsonResponse([
    codeRedemption('check-refused', 'invalid_code', CHECK_ASSERTION),
    codeRedemption('check-unauthenticated', 'invalid_client_credentials', CHECK_ASSERTION),
    codeRedemption('user-refused', 'invalid_code', USER_ASSERTION),
  ]),
}))

const { AuthEventsLogger } = await import('../src/lib/auth-events-logger')

class PolledAuthEvents extends AuthEventsLogger {
  poll(): Promise<void> {
    return this.pollKeycloakEvents()
  }
}

describe('Auth events: sign-in health checks', () => {
  useTestEnv()

  it('leaves out the expected refusal of a check, and keeps a check that failed and every real redemption', async () => {
    const { subdir, dir } = logsSubdir('test-auth-sign-in-check')
    await withDisposableDir(dir, async () => {
      const log = new PolledAuthEvents(subdir)
      await log.initialize()
      await log.poll()

      expect(log.getRecentEvents().map(event => event.id).sort()).toEqual(['check-unauthenticated', 'user-refused'])
      expect(log.getAnalytics()?.totalEvents).toBe(2)
    })
  })
})
