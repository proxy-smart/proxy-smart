// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { tenantKey, untenantedKey } from '../tenant-context'
import { TenantKeyed } from './tenant-keyed'

/** A Map whose keys belong to the current tenant: lookups, iteration and clear() never reach another tenant's entries. */
export class TenantMap<TValue> extends TenantKeyed<TValue, Map<string, TValue>> implements Iterable<[string, TValue]> {
  constructor() {
    super(new Map())
  }

  set(key: string, value: TValue): this {
    this.store.set(tenantKey(key), value)
    return this
  }

  /** Drops matching entries of every tenant, for work that runs outside any request. */
  deleteInEveryTenant(matches: (key: string) => boolean): void {
    for (const stored of [...this.store.keys()]) {
      if (matches(untenantedKey(stored))) this.store.delete(stored)
    }
  }

  *[Symbol.iterator](): Iterator<[string, TValue]> {
    for (const key of this.keys()) {
      const value = this.store.get(tenantKey(key))
      if (value !== undefined) yield [key, value]
    }
  }
}
