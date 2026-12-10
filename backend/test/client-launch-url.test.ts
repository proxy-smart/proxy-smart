// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'

const kc = fakeKcAdmin({ clients: [{ clientId: 'viewer', attributes: { launch_url: 'https://viewer.example.org/launch' } }] })
let lookups = 0
const find = kc.admin.clients.find
kc.admin.clients.find = async (query) => {
  if (++lookups === 1) throw new Error('connect ECONNREFUSED')
  return find(query)
}
mockKcAdminFactory(async () => kc.admin)

const { resolveClientLaunchUrl } = await import('../src/lib/client-launch-url')

describe('the launch URL of the app that minted a share link', () => {
  it('is looked up again after Keycloak failed to answer', async () => {
    expect(await resolveClientLaunchUrl('viewer')).toBeNull()
    expect(await resolveClientLaunchUrl('viewer')).toBe('https://viewer.example.org/launch')
    expect(await resolveClientLaunchUrl('viewer')).toBe('https://viewer.example.org/launch')
    expect(lookups).toBe(2)
  })
})
