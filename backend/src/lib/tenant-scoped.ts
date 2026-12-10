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

function inheritedMembers(instance: object): Map<string, PropertyDescriptor> {
  const members = new Map<string, PropertyDescriptor>()
  for (let proto: object | null = Object.getPrototypeOf(instance); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name)
      if (name !== 'constructor' && descriptor && !members.has(name)) members.set(name, descriptor)
    }
  }
  return members
}

/**
 * Stands in for a module-level instance and is that instance for the deployment realm. Inside a tenant its methods
 * and getters answer from the tenant's own instance, made on first use; plain fields stay the deployment's.
 */
export function tenantScoped<T extends object>(create: () => T): T {
  const deployment = create()
  const tenants = new Map<string, T>()
  const current = (): T => {
    const tenant = currentTenant()
    if (!tenant) return deployment
    const existing = tenants.get(tenant.realm)
    if (existing) return existing
    const created = create()
    tenants.set(tenant.realm, created)
    return created
  }

  for (const [name, descriptor] of inheritedMembers(deployment)) {
    if (typeof descriptor.value === 'function') {
      const method: unknown = descriptor.value
      Object.defineProperty(deployment, name, {
        configurable: true,
        writable: true,
        value(...args: unknown[]): unknown {
          const instance = current()
          const target: unknown = instance === deployment ? method : Reflect.get(instance, name)
          if (typeof target !== 'function') throw new TypeError(`${name} is not a method of the tenant's instance`)
          return Reflect.apply(target, instance, args)
        },
      })
    } else if (descriptor.get) {
      const getter = descriptor.get
      Object.defineProperty(deployment, name, {
        configurable: true,
        get(): unknown {
          const instance = current()
          return instance === deployment ? Reflect.apply(getter, deployment, []) : Reflect.get(instance, name)
        },
      })
    }
  }

  releasers.push((realm) => {
    const instance = tenants.get(realm)
    if (!instance) return
    tenants.delete(realm)
    dispose(instance)
  })
  return deployment
}
