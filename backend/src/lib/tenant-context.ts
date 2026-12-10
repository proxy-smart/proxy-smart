// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from '../config'

/** A tenant is one Keycloak realm served on its own origin; outside any tenant the deployment's own realm and BASE_URL apply. */
export interface Tenant {
  realm: string
  /** Public origin the tenant is reached on, e.g. https://acme.proxy-smart.com */
  origin: string
  /** The realm's own admin service client; without it the backend has no admin access in this tenant. */
  adminClient?: { id: string; secret: string }
}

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

/** The current tenant's keys among `keys`, without the tenant prefix. */
export function ownTenantKeys(keys: Iterable<string>): string[] {
  const prefix = tenantKey('')
  const own: string[] = []
  for (const key of keys) if (key.startsWith(prefix)) own.push(key.slice(prefix.length))
  return own
}
