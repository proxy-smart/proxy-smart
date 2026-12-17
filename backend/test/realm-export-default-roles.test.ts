// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// The default role composite is the single source of baseline roles; seeded users must not restate it.
import { describe, it, expect } from 'bun:test'
import { stringArray } from '@proxy-smart/guards'
import { readRealmExport, realmExportPaths, realmExportLabel, usersWithSeededSecrets, type RealmExport } from './helpers/realm-exports'
import { DEFAULT_ADMIN_REALM_ROLES, KEYCLOAK_REALM_MANAGEMENT_CLIENT, PRODUCT_ADMIN_ROLE, REALM_MANAGEMENT_WRITE_ROLES } from '../src/lib/admin-roles'

/** Every realm export; deployed realms arrive via REALM_EXPORT_PATHS from proxy-smart-infra. */
const EXPORTS: { name: string; realm: RealmExport }[] = realmExportPaths().map((path) => ({
  name: realmExportLabel(path),
  realm: readRealmExport(path),
}))

// Resolved by name: under proxy-smart-infra's REALM_EXPORT_PATHS the dev export is absent and dev blocks skip.
const devExport = EXPORTS.find(({ name }) => name.endsWith('keycloak/realm-export.json'))
const HAS_DEV_EXPORT = devExport !== undefined
const realm: RealmExport = devExport?.realm ?? {}

const DEFAULT_ROLE = 'default-roles-proxy-smart'
const composite = realm.defaultRole?.composites?.realm ?? []
/** Users the import actually creates with roles; service accounts carry none. */
const seeded = (realm.users ?? []).filter((u) => u.realmRoles !== undefined)

describe.skipIf(!HAS_DEV_EXPORT)('realm default role composite', () => {
  it('is the realm default and grants offline_access', () => {
    expect(realm.defaultRole?.name).toBe(DEFAULT_ROLE)
    expect(composite).toContain('offline_access')
    expect(composite).toContain('user')
  })

  it('defines every role the composite references', () => {
    const defined = new Set((realm.roles?.realm ?? []).map((r) => r.name))
    for (const role of composite) {
      expect(defined.has(role)).toBe(true)
    }
  })
})

describe.skipIf(!HAS_DEV_EXPORT)('offline session lifetime', () => {
  it('enforces a maximum lifespan, not only an idle timeout', () => {
    // Without a max lifespan, an offline session refreshed once per idle window never expires.
    expect(realm.offlineSessionMaxLifespanEnabled).toBe(true)
    expect(realm.offlineSessionMaxLifespan ?? 0).toBeGreaterThan(0)
  })

  it('keeps the ceiling above the idle window, or it would expire sessions early', () => {
    expect(realm.offlineSessionMaxLifespan ?? 0).toBeGreaterThan(realm.offlineSessionIdleTimeout ?? Number.POSITIVE_INFINITY)
  })
})

describe.skipIf(!HAS_DEV_EXPORT)('assigned roles', () => {
  const definedRealm = new Set((realm.roles?.realm ?? []).map((r) => r.name))

  it('are all defined, since an import creates an undefined one empty', () => {
    for (const user of realm.users ?? []) {
      for (const role of user.realmRoles ?? []) expect(definedRealm).toContain(role)
      for (const [client, roles] of Object.entries(user.clientRoles ?? {})) {
        if (client === KEYCLOAK_REALM_MANAGEMENT_CLIENT) continue
        const defined = (realm.roles?.client?.[client] ?? []).map((r) => r.name)
        for (const role of stringArray(roles) ?? []) expect(defined).toContain(role)
      }
    }
  })

  it('leave the names Keycloak uses for its own admin roles to Keycloak', () => {
    const own = [...definedRealm, ...Object.values(realm.roles?.client ?? {}).flat().map((r) => r.name)]
    for (const reserved of ['admin', ...REALM_MANAGEMENT_WRITE_ROLES]) expect(own).not.toContain(reserved)
  })
})

describe.skipIf(!HAS_DEV_EXPORT)('the product admin role', () => {
  const productAdmin = (realm.roles?.realm ?? []).find((r) => r.name === PRODUCT_ADMIN_ROLE)
  const management = productAdmin?.composites?.client?.[KEYCLOAK_REALM_MANAGEMENT_CLIENT] ?? []

  it('alone passes the Keycloak admin API gate, which needs a realm-management role', () => {
    expect(productAdmin?.composite).toBe(true)
    expect(management.some((role) => REALM_MANAGEMENT_WRITE_ROLES.has(role))).toBe(true)
  })

  it('reads and manages what the admin console shows', () => {
    for (const role of ['view-realm', 'view-users', 'view-clients', 'view-identity-providers', 'manage-realm', 'manage-users', 'manage-clients', 'manage-identity-providers']) {
      expect(management).toContain(role)
    }
  })

  it('cannot impersonate users', () => {
    expect(management).not.toContain('impersonation')
    expect(management).not.toContain('realm-admin')
  })
})

describe.skipIf(!HAS_DEV_EXPORT)('seeded users', () => {
  it('exist, so the assertions below are not vacuous', () => {
    expect(seeded.length).toBeGreaterThan(0)
  })

  it('are all assigned the default composite', () => {
    // A realm import takes `realmRoles` literally.
    for (const user of seeded) {
      expect(user.realmRoles).toContain(DEFAULT_ROLE)
    }
  })

  it('never restate a role the composite already grants', () => {
    for (const user of seeded) {
      for (const role of user.realmRoles ?? []) {
        expect(composite).not.toContain(role)
      }
    }
  })

  it('keeps genuinely per-user roles, which are not in the composite', () => {
    const admin = seeded.find((u) => u.username === 'admin')
    expect(admin?.realmRoles).toContain(PRODUCT_ADMIN_ROLE)
  })
})

describe('every realm export agrees', () => {
  for (const { name, realm: r } of EXPORTS) {
    const realmRoles = r.roles?.realm ?? []

    it(`${name}: defines the product admin role`, () => {
      expect(realmRoles.some((x) => x.name === PRODUCT_ADMIN_ROLE)).toBe(true)
    })

    it(`${name}: caps offline sessions`, () => {
      expect(r.offlineSessionMaxLifespanEnabled).toBe(true)
    })

    it(`${name}: grants offline_access through the default composite`, () => {
      expect(r.defaultRole?.composites?.realm).toContain('offline_access')
    })
  }
})

describe('the initial administrator on a fresh deploy', () => {
  // Inert in this repo; proxy-smart-infra CI runs it via REALM_EXPORT_PATHS.
  const DEPLOYED = EXPORTS.filter(({ name }) => !name.endsWith('keycloak/realm-export.json'))
  // The operator's own admin; proxy-smart-infra sets it, and unset only the count is checked.
  const SOLE_ADMIN = process.env.REALM_ADMIN_USERNAME?.trim()

  for (const { name, realm: r } of DEPLOYED) {
    const users = r.users ?? []
    const admins = users.filter((u) => (u.realmRoles ?? []).some((role) => DEFAULT_ADMIN_REALM_ROLES.includes(role)))

    it(`${name}: seeds exactly one administrator${SOLE_ADMIN ? `, and it is ${SOLE_ADMIN}` : ''}`, () => {
      expect(admins).toHaveLength(1)
      if (SOLE_ADMIN) expect(admins.map((u) => u.username)).toEqual([SOLE_ADMIN])
    })

    it(`${name}: seeds that admin with no secret in the file`, () => {
      expect(usersWithSeededSecrets({ users: admins })).toEqual([])
    })

    it(`${name}: gives that admin the default composite too`, () => {
      expect(admins[0]?.realmRoles).toContain('default-roles-proxy-smart')
    })

    it(`${name}: seeds no other human account`, () => {
      const humans = users.filter((u) => !(u.username ?? '').startsWith('service-account-'))
      expect(humans.map((u) => u.username)).toEqual(admins.map((u) => u.username))
    })
  }
})
