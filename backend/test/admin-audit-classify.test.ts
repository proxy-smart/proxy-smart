// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterAll, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import { adminAuditPlugin } from '../src/lib/admin-audit-middleware'
import { adminAuditLogger } from '../src/lib/admin-audit-logger'

const logSpy = spyOn(adminAuditLogger, 'log').mockImplementation(async () => {})
afterAll(() => logSpy.mockRestore())

const app = new Elysia().use(
  new Elysia({ prefix: '/admin' })
    .use(adminAuditPlugin)
    .post('/shutdown', () => ({ ok: true }))
    .post('/widgets', () => ({ ok: true })),
)

async function audited(path: string, headers: Record<string, string> = {}) {
  await app.handle(new Request(`http://localhost${path}`, { method: 'POST', headers }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  return logSpy.mock.calls.map(([event]) => event).filter((event) => event.path === path).pop()
}

async function auditedAction(path: string): Promise<string | undefined> {
  return (await audited(path))?.action
}

describe('admin audit action classification', () => {
  it.serial('records a server control POST as an action', async () => {
    expect(await auditedAction('/admin/shutdown')).toBe('action')
  })

  it.serial('records a POST to a collection as a create', async () => {
    expect(await auditedAction('/admin/widgets')).toBe('create')
  })

  it.serial('records the viewer address of a request CloudFront verified', async () => {
    const saved = process.env.CLOUDFRONT_ORIGIN_SECRET
    process.env.CLOUDFRONT_ORIGIN_SECRET = 'origin-secret-value'
    try {
      const event = await audited('/admin/widgets', {
        'x-origin-verify': 'origin-secret-value',
        'cloudfront-viewer-address': '203.0.113.50:46532',
      })
      expect(event?.ipAddress).toBe('203.0.113.50')
    } finally {
      if (saved === undefined) delete process.env.CLOUDFRONT_ORIGIN_SECRET
      else process.env.CLOUDFRONT_ORIGIN_SECRET = saved
    }
  })
})
