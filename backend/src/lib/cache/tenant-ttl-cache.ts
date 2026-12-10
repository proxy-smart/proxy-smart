// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { tenantKey } from '../tenant-context'
import { TtlCache, type TtlCacheOptions } from './ttl-cache'

/** A TtlCache whose every key belongs to the current tenant: reads, writes and clear() never reach another tenant's entries. */
export class TenantTtlCache<TValue> {
  private readonly cache: TtlCache<TValue>

  constructor(options: TtlCacheOptions) {
    this.cache = new TtlCache(options)
  }

  get(key: string): TValue | undefined {
    return this.cache.get(tenantKey(key))
  }

  has(key: string): boolean {
    return this.cache.has(tenantKey(key))
  }

  set(key: string, value: TValue, ttlMs?: number): void {
    this.cache.set(tenantKey(key), value, ttlMs)
  }

  getOrLoad(key: string, load: () => Promise<TValue>, ttlMs?: number | ((value: TValue) => number)): Promise<TValue> {
    return this.cache.getOrLoad(tenantKey(key), load, ttlMs)
  }

  delete(key: string): boolean {
    return this.cache.delete(tenantKey(key))
  }

  /** The current tenant's keys, without the tenant prefix. */
  keys(): string[] {
    const prefix = tenantKey('')
    return this.cache.keys().filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
  }

  values(): TValue[] {
    return this.keys().flatMap((key) => {
      const value = this.cache.get(tenantKey(key))
      return value === undefined ? [] : [value]
    })
  }

  get size(): number {
    return this.keys().length
  }

  /** Drops the current tenant's entries only. */
  clear(): void {
    for (const key of this.keys()) this.cache.delete(tenantKey(key))
  }

  dispose(): void {
    this.cache.dispose()
  }
}
