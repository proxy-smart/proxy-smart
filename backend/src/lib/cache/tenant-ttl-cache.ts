// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { tenantKey } from '../tenant-context'
import { TenantKeyed } from './tenant-keyed'
import { TtlCache, type TtlCacheOptions } from './ttl-cache'

/** A TtlCache whose every key belongs to the current tenant: reads, writes and clear() never reach another tenant's entries. */
export class TenantTtlCache<TValue> extends TenantKeyed<TValue, TtlCache<TValue>> {
  constructor(options: TtlCacheOptions) {
    super(new TtlCache(options))
  }

  set(key: string, value: TValue, ttlMs?: number): void {
    this.store.set(tenantKey(key), value, ttlMs)
  }

  getOrLoad(key: string, load: () => Promise<TValue>, ttlMs?: number | ((value: TValue) => number)): Promise<TValue> {
    return this.store.getOrLoad(tenantKey(key), load, ttlMs)
  }

  dispose(): void {
    this.store.dispose()
  }
}
