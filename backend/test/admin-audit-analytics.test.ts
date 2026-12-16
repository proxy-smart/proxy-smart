// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { join } from 'path'
import { adminAuditLogger, type AdminAuditEvent } from '../src/lib/admin-audit-logger'
import { runInTenant } from '../src/lib/tenant-context'
import { randomSuffix, withDisposableDir, writeJsonl } from './helpers/jsonl-log'

const HOUR_MS = 60 * 60 * 1000

function auditEvent(id: string, hoursAgo: number, success: boolean): AdminAuditEvent {
  return {
    id, timestamp: new Date(Date.now() - hoursAgo * HOUR_MS).toISOString(), actor: { sub: 'admin-1' }, method: 'POST', path: '/admin/roles',
    action: 'create', resource: 'roles', statusCode: success ? 201 : 500, success, durationMs: 3,
  }
}

describe('admin audit analytics', () => {
  it('counts the last 24 hours only, recent failures included, while older events stay listed', async () => {
    const realm = `audit-${randomSuffix()}`
    const dir = join(process.cwd(), 'logs', `tenant.${realm}.admin-audit`)
    await withDisposableDir(dir, () => runInTenant({ realm, origin: 'https://audit.example.org' }, async () => {
      writeJsonl(dir, [
        auditEvent('old-failure', 72, false),
        auditEvent('recent-failure', 2, false),
        auditEvent('success-1', 1, true),
        auditEvent('success-2', 0, true),
      ], 'admin-audit.jsonl')
      await adminAuditLogger.initialize()

      const analytics = adminAuditLogger.getAnalytics()
      expect(analytics?.recentFailures.map((event) => event.id)).toEqual(['recent-failure'])
      expect(analytics?.totalActions).toBe(3)
      expect(analytics?.successRate).toBe(66.67)
      expect(adminAuditLogger.getRecentEvents({ success: false }).map((event) => event.id)).toEqual(['recent-failure', 'old-failure'])
    }))
  })
})
