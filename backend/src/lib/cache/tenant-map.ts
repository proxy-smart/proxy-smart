// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { ownTenantKeys, tenantKey, untenantedKey } from '../tenant-context'

/** A Map whose keys belong to the current tenant: lookups, iteration and clear() never reach another tenant's entries. */
export class TenantMap<TValue> implements Iterable<[string, TValue]> {
  private readonly entries = new Map<string, TValue>()

  get(key: string): TValue | undefined {
    return this.entries.get(tenantKey(key))
  }

  has(key: string): boolean {
    return this.entries.has(tenantKey(key))
  }

  set(key: string, value: TValue): this {
    this.entries.set(tenantKey(key), value)
    return this
  }

  delete(key: string): boolean {
    return this.entries.delete(tenantKey(key))
  }

  keys(): string[] {
    return ownTenantKeys(this.entries.keys())
  }

  values(): TValue[] {
    return Array.from(this, ([, value]) => value)
  }

  get size(): number {
    return this.keys().length
  }

  /** Drops the current tenant's entries only. */
  clear(): void {
    for (const key of this.keys()) this.entries.delete(tenantKey(key))
  }

  /** Drops matching entries of every tenant, for work that runs outside any request. */
  deleteInEveryTenant(matches: (key: string) => boolean): void {
    for (const stored of [...this.entries.keys()]) {
      if (matches(untenantedKey(stored))) this.entries.delete(stored)
    }
  }

  *[Symbol.iterator](): Iterator<[string, TValue]> {
    for (const key of this.keys()) {
      const value = this.entries.get(tenantKey(key))
      if (value !== undefined) yield [key, value]
    }
  }
}
