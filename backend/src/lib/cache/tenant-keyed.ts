// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { ownTenantKeys, tenantKey } from '../tenant-context'

/** What a tenant-keyed view needs of the store under it. */
export interface KeyedStore<TValue> {
  get(key: string): TValue | undefined
  has(key: string): boolean
  delete(key: string): boolean
  keys(): Iterable<string>
}

/** A store seen through the current tenant: reads, deletes and clear() never reach another tenant's entries. */
export abstract class TenantKeyed<TValue, TStore extends KeyedStore<TValue>> {
  protected constructor(protected readonly store: TStore) {}

  get(key: string): TValue | undefined {
    return this.store.get(tenantKey(key))
  }

  has(key: string): boolean {
    return this.store.has(tenantKey(key))
  }

  delete(key: string): boolean {
    return this.store.delete(tenantKey(key))
  }

  /** The current tenant's keys, without the tenant prefix. */
  keys(): string[] {
    return ownTenantKeys(this.store.keys())
  }

  values(): TValue[] {
    return this.keys().flatMap((key) => {
      const value = this.store.get(tenantKey(key))
      return value === undefined ? [] : [value]
    })
  }

  get size(): number {
    return this.keys().length
  }

  /** Drops the current tenant's entries only. */
  clear(): void {
    for (const key of this.keys()) this.store.delete(tenantKey(key))
  }

  /** Drops every tenant's entries, for a change another node announced without naming its tenant. */
  clearEveryTenant(): void {
    for (const key of [...this.store.keys()]) this.store.delete(key)
  }
}
