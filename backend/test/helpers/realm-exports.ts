// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { existsSync, readFileSync, readdirSync } from 'fs'
import { join, isAbsolute } from 'path'
import type ClientScopeRepresentation from '@keycloak/keycloak-admin-client/lib/defs/clientScopeRepresentation.js'
import type RealmRepresentation from '@keycloak/keycloak-admin-client/lib/defs/realmRepresentation.js'
import type UserRepresentation from '@keycloak/keycloak-admin-client/lib/defs/userRepresentation.js'
import { isRecord } from '@proxy-smart/guards'

const REPO = join(import.meta.dir, '..', '..', '..')

export const DEV_REALM_EXPORT_PATH = join(REPO, 'keycloak', 'realm-export.json')

/** A seeded user; credentials stay unknown because an import also accepts fields the admin client does not type. */
export interface SeededUser extends Omit<UserRepresentation, 'credentials'> {
  credentials?: unknown[]
}

/** Keycloak's realm representation, with the client scopes it leaves untyped. */
export interface RealmExport extends Omit<RealmRepresentation, 'clientScopes' | 'users'> {
  clientScopes?: ClientScopeRepresentation[]
  users?: SeededUser[]
}

const ENV_PLACEHOLDER = /^\$\{[^${}]+\}$/
const PLACEHOLDER_CREDENTIAL_FIELDS = new Set(['type', 'value', 'temporary', 'userLabel'])

/** One temporary password whose value Keycloak fills from the environment at import, and nothing else. */
function seedsOnlyPlaceholderPassword(credentials: unknown[]): boolean {
  const [credential, ...rest] = credentials
  return rest.length === 0
    && isRecord(credential)
    && Object.keys(credential).every((key) => PLACEHOLDER_CREDENTIAL_FIELDS.has(key))
    && (credential.type === undefined || credential.type === 'password')
    && credential.temporary === true
    && typeof credential.value === 'string'
    && ENV_PLACEHOLDER.test(credential.value)
}

/** Usernames that would be imported with a secret in the file. */
export function usersWithSeededSecrets(realm: Pick<RealmExport, 'users'>): string[] {
  return (realm.users ?? [])
    .filter((user) => (user.credentials?.length ?? 0) > 0 && !seedsOnlyPlaceholderPassword(user.credentials ?? []))
    .map((user) => String(user.username ?? '<unnamed>'))
}

const REALM_LISTS = ['users', 'clients', 'clientScopes', 'identityProviders', 'groups'] as const

function isRealmExport(value: unknown): value is RealmExport {
  return isRecord(value)
    && typeof value.realm === 'string'
    && REALM_LISTS.every((key) => value[key] === undefined || Array.isArray(value[key]))
}

export function readRealmExport(path: string): RealmExport {
  const realm: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRealmExport(realm)) throw new Error(`${path} is not a Keycloak realm export`)
  return realm
}

/**
 * Every realm export these tests should validate.
 *
 * The list is discovered rather than hardcoded because the environment realms
 * moved out of this repository: they name one operator's users, clients and
 * identity providers, so they live in proxy-smart-infra. A hardcoded list would
 * have made this repo's tests fail the moment they left, and — worse — would
 * have quietly stopped covering them.
 *
 * REALM_EXPORT_PATHS lets another repository point these same tests at its own
 * realms instead of forking the assertions. That is how proxy-smart-infra
 * validates prod and beta: one copy of the rules, two sets of data.
 */
export function realmExportPaths(): string[] {
  const override = process.env.REALM_EXPORT_PATHS?.trim()
  if (override) {
    // Comma or newline only. A colon separator would split "C:/..." at the
    // drive letter, and .gitattributes makes this repo's CI run on paths from
    // both platforms.
    return override
      .split(/[,\n]/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => (isAbsolute(p) ? p : join(REPO, p)))
  }

  const found = [DEV_REALM_EXPORT_PATH].filter(existsSync)

  const deployDir = join(REPO, 'deploy')
  if (existsSync(deployDir)) {
    for (const entry of readdirSync(deployDir)) {
      const candidate = join(deployDir, entry, 'realm-export.json')
      if (existsSync(candidate)) found.push(candidate)
    }
  }

  if (found.length === 0) {
    throw new Error(
      'No realm exports found. Set REALM_EXPORT_PATHS, or run from a checkout containing keycloak/realm-export.json.',
    )
  }
  return found
}

/** Repo-relative label for test names, so output reads the same either way. */
export function realmExportLabel(path: string): string {
  return path.startsWith(REPO) ? path.slice(REPO.length + 1).replace(/\\/g, '/') : path
}
