// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { currentTenant } from './tenant-context'

const releasers: ((realm: string) => void)[] = []

function dispose(instance: object): void {
  const method: unknown = Reflect.get(instance, 'dispose')
  if (typeof method === 'function') Reflect.apply(method, instance, [])
}

/** Drops every instance a tenant holds, disposing those that can be; its next use starts fresh. */
export function releaseTenantScoped(realm: string): void {
  for (const release of releasers) release(realm)
}

/** Stands in for a module-level instance: the deployment realm keeps the one made at import, each tenant gets its own on first use. */
export function tenantScoped<T extends object>(create: () => T): T {
  const deployment = create()
  const tenants = new Map<string, T>()
  releasers.push((realm) => {
    const instance = tenants.get(realm)
    if (!instance) return
    tenants.delete(realm)
    dispose(instance)
  })
  const current = (): T => {
    const tenant = currentTenant()
    if (!tenant) return deployment
    const existing = tenants.get(tenant.realm)
    if (existing) return existing
    const created = create()
    tenants.set(tenant.realm, created)
    return created
  }
  return new Proxy(deployment, {
    get(_target, property) {
      const instance = current()
      const value: unknown = Reflect.get(instance, property, instance)
      return typeof value === 'function' ? value.bind(instance) : value
    },
    set(_target, property, value) {
      return Reflect.set(current(), property, value)
    },
    has(_target, property) {
      return Reflect.has(current(), property)
    },
  })
}
