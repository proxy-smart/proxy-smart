// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'
import type RoleRepresentation from '@keycloak/keycloak-admin-client/lib/defs/roleRepresentation'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { PRODUCT_ADMIN_PERMISSIONS, PRODUCT_ADMIN_ROLE } from '../src/lib/admin-roles'

process.env.KEYCLOAK_REALM = 'proxy-smart'

const { admin } = fakeKcAdmin()
let realmRoles: RoleRepresentation[] = []
let granted: { roleId: string; name: string }[] = []
let refusedByKeycloak: string[] = []
const managementRoles = ['realm-admin', 'impersonation', ...PRODUCT_ADMIN_PERMISSIONS].map((name) => ({ id: `rm-${name}`, name }))

admin.roles.findOneByName = async (query) => realmRoles.find((role) => role.name === query?.name)
admin.roles.create = async (role) => {
  realmRoles.push({ id: 'created', ...role })
  return { roleName: role?.name ?? '' }
}
admin.roles.createComposite = async ({ roleId }, roles) => {
  for (const { name = '' } of roles) {
    if (refusedByKeycloak.includes(name)) throw new Error('HTTP 403 Forbidden')
    granted.push({ roleId, name })
  }
}
admin.clients.find = async () => [{ id: 'realm-management-id', clientId: 'realm-management' }]
admin.clients.listRoles = async () => managementRoles
mockKcAdminFactory(async () => admin)

const { ensureProductAdminRole } = await import('@/init/realm-settings')

describe('ensureProductAdminRole', () => {
  beforeEach(() => {
    realmRoles = [{ id: 'r-admin', name: 'admin' }]
    granted = []
    refusedByKeycloak = []
  })

  it('creates the role with its permissions and grants it to nobody', async () => {
    await ensureProductAdminRole()
    expect(realmRoles.map((role) => role.name)).toEqual(['admin', PRODUCT_ADMIN_ROLE])
    expect(granted).toEqual(PRODUCT_ADMIN_PERMISSIONS.map((name) => ({ roleId: 'created', name })))
  })

  it('keeps the other permissions when Keycloak refuses one', async () => {
    refusedByKeycloak = ['manage-events']
    await ensureProductAdminRole()
    expect(granted.map(({ name }) => name)).toEqual(PRODUCT_ADMIN_PERMISSIONS.filter((name) => name !== 'manage-events'))
  })

  it('fills a role that older realm exports created without any permission', async () => {
    realmRoles.push({ id: 'existing', name: PRODUCT_ADMIN_ROLE, composite: false })
    await ensureProductAdminRole()
    expect(realmRoles).toHaveLength(2)
    expect(granted).toEqual(PRODUCT_ADMIN_PERMISSIONS.map((name) => ({ roleId: 'existing', name })))
  })

  it('never changes a role that already grants something', async () => {
    realmRoles.push({ id: 'existing', name: PRODUCT_ADMIN_ROLE, composite: true })
    await ensureProductAdminRole()
    expect(granted).toEqual([])
  })

  it('grants what the bundled realm declares for the role', () => {
    const Realm = z.object({ roles: z.object({ realm: z.array(z.object({
      name: z.string(),
      composites: z.object({ client: z.record(z.string(), z.array(z.string())).optional() }).optional(),
    })) }) })
    const realm = Realm.parse(JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'keycloak', 'realm-export.json'), 'utf-8')))
    const declared = realm.roles.realm.find((role) => role.name === PRODUCT_ADMIN_ROLE)?.composites?.client?.['realm-management']
    expect([...declared ?? []].sort()).toEqual([...PRODUCT_ADMIN_PERMISSIONS].sort())
  })
})
