// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Tenant } from '@proxy-smart/extension-api'
import { config } from '../config'

const storage = new AsyncLocalStorage<Tenant>()

export function runInTenant<T>(tenant: Tenant, fn: () => T): T {
  return storage.run(tenant, fn)
}

export function currentTenant(): Tenant | undefined {
  return storage.getStore()
}

/** Prefixes a cache key with the effective realm, so a module-level cache never answers one tenant with another's entry. */
export function tenantKey(key: string): string {
  return `${config.keycloak.realm ?? ''}\u0000${key}`
}

/** A tenantKey without its tenant, whichever tenant it belongs to. */
export function untenantedKey(stored: string): string {
  return stored.slice(stored.indexOf('\u0000') + 1)
}

const STORAGE_PREFIX = 'tenant.'

/** A key in shared storage (database rows, files); the deployment's realm keeps the bare key, so its existing data needs no migration. */
export function tenantStorageKey(key: string): string {
  const tenant = currentTenant()
  return tenant ? `${STORAGE_PREFIX}${tenant.realm}.${key}` : key
}

/** The key as the current tenant knows it, or null when `stored` belongs to another tenant. */
export function fromTenantStorageKey(stored: string): string | null {
  const tenant = currentTenant()
  if (!tenant) return stored.startsWith(STORAGE_PREFIX) ? null : stored
  const prefix = `${STORAGE_PREFIX}${tenant.realm}.`
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : null
}

/** tenantStorageKey, or null for a key that already names a tenant's storage and so could reach another tenant's row. */
export function ownTenantStorageKey(key: string): string | null {
  const stored = tenantStorageKey(key)
  return fromTenantStorageKey(stored) === key ? stored : null
}

/** The current tenant's keys among `keys`, without the tenant prefix. */
export function ownTenantKeys(keys: Iterable<string>): string[] {
  const prefix = tenantKey('')
  const own: string[] = []
  for (const key of keys) if (key.startsWith(prefix)) own.push(key.slice(prefix.length))
  return own
}
