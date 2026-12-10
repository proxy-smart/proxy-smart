// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach } from 'bun:test'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import type RoleRepresentation from '@keycloak/keycloak-admin-client/lib/defs/roleRepresentation'

process.env.KEYCLOAK_REALM = 'proxy-smart'

const { admin } = fakeKcAdmin()
const realmRoles: RoleRepresentation[] = [{ id: 'r-offline', name: 'offline_access' }, { id: 'r-user', name: 'user' }]
let composites: RoleRepresentation[] = []
const added: RoleRepresentation[][] = []
admin.realms.findOne = async () => ({ defaultRole: { id: 'default-role', name: 'default-roles-acme' } })
admin.roles.getCompositeRolesForRealm = async () => composites
admin.roles.findOneByName = async (query) => realmRoles.find((role) => role.name === query?.name)
admin.roles.createComposite = async (_query, roles) => { added.push(roles) }
mockKcAdminFactory(async () => admin)

const { ensureDefaultRoleComposites } = await import('@/init/realm-settings')

describe('ensureDefaultRoleComposites', () => {
  beforeEach(() => { added.length = 0 })

  it('repairs the empty default role an imported realm starts with', async () => {
    composites = []
    await ensureDefaultRoleComposites()
    expect(added).toEqual([realmRoles])
  })

  it('adds only what is missing', async () => {
    composites = [{ id: 'r-user', name: 'user' }]
    await ensureDefaultRoleComposites()
    expect(added).toEqual([[{ id: 'r-offline', name: 'offline_access' }]])
  })

  it('leaves a complete default role alone', async () => {
    composites = [...realmRoles]
    await ensureDefaultRoleComposites()
    expect(added).toEqual([])
  })
})
