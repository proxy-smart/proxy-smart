// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from '../config'

/** A tenant is one Keycloak realm; outside any tenant the deployment's own realm applies. */
export interface Tenant {
  realm: string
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
