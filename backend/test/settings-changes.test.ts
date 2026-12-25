// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterEach } from 'bun:test'
import type { Tenant } from '@proxy-smart/extension-api'
import { config } from '../src/config'
import { SettingsChanges } from '../src/lib/settings-changes'
import { runInTenant } from '../src/lib/tenant-context'
import { registerTenantResolver } from '../src/lib/tenant-resolver'
import { MemoryFeed } from './helpers/memory-feed'
import { useTestEnv } from './helpers/test-env'

const tenant = (realm: string): Tenant => ({ realm, origin: `https://${realm}.example.org` })

describe('settings saved on one node', () => {
  useTestEnv()
  const cleanups: Array<() => void> = []
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

  function nodes(tenants: Tenant[] = []) {
    const shared = new MemoryFeed()
    const saving = new SettingsChanges(shared)
    const other = new SettingsChanges(shared)
    cleanups.push(() => saving.dispose(), () => other.dispose())
    cleanups.push(registerTenantResolver({ resolve: () => 'default', list: async () => tenants }))
    const reloaded: Array<string | null> = []
    const reload = async () => { reloaded.push(config.keycloak.realm); return true }
    return { saving, other, reloaded, reload }
  }

  it.serial('are read again once by the others', async () => {
    const { saving, other, reloaded, reload } = nodes()
    await other.catchUp(reload)
    expect(reloaded).toEqual([])
    await saving.announce()
    await other.catchUp(reload)
    await other.catchUp(reload)
    expect(reloaded).toEqual([config.keycloak.realm])
  })

  it.serial('are read again until that succeeds', async () => {
    const { saving, other, reloaded, reload } = nodes()
    await saving.announce()
    await other.catchUp(async () => false)
    await other.catchUp(async () => { throw new Error('Keycloak is down') })
    await other.catchUp(reload)
    await other.catchUp(reload)
    expect(reloaded).toEqual([config.keycloak.realm])
  })

  it.serial('are read again only for the tenant they belong to', async () => {
    const acme = tenant('acme')
    const { saving, other, reloaded, reload } = nodes([acme, tenant('globex')])
    await runInTenant(acme, () => saving.announce())
    await other.catchUp(reload)
    expect(reloaded).toEqual(['acme'])
  })
})
