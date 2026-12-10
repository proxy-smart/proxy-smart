// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { AdminConfigBackend, AdminConfigValue, VersionedAdminConfigValue } from '../../src/lib/admin-config-store'

/** Keyed in-memory backend with compare-and-set, standing in for the shared Postgres table. */
export class MemoryAdminConfigBackend implements AdminConfigBackend {
  readonly values = new Map<string, AdminConfigValue>()
  private readonly versions = new Map<string, number>()

  async load(key: string): Promise<AdminConfigValue | null> {
    const value = this.values.get(key)
    return value ? structuredClone(value) : null
  }

  async store(key: string, value: AdminConfigValue): Promise<void> {
    this.values.set(key, structuredClone(value))
    this.versions.set(key, this.version(key) + 1)
  }

  async loadVersioned(key: string): Promise<VersionedAdminConfigValue> {
    return { value: await this.load(key), version: this.version(key) }
  }

  async storeIfVersion(key: string, value: AdminConfigValue, expectedVersion: number): Promise<boolean> {
    if (this.version(key) !== expectedVersion) return false
    await this.store(key, value)
    return true
  }

  private version(key: string): number {
    return this.versions.get(key) ?? 0
  }
}
