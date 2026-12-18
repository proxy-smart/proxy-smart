// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * SMART Launch Context Session Store
 *
 * Per-session state for the SMART on FHIR authorization flow, keyed by the OAuth
 * `state` param and consumed at token exchange:
 *
 *   App -> /authorize -> IdP /auth -> /auth/smart-callback -> [picker?] -> App with code
 *   App -> /token -> proxy reads session context + IdP token -> enriched response
 *
 * Each step may land on a different backend node, so with a database the sessions live in
 * Postgres; without one they stay in this process (single node, development, tests).
 */

import { MemoryStore, type ILaunchContextStore, type LaunchSession } from '@proxy-smart/auth'
import { smartLogger } from './smart-logger'
import { fromTenantStorageKey, ownTenantStorageKey } from './tenant-context'
import { hasDatabaseUrl } from './pg-pool'
import { OutageNotice } from './cache/pg-expiring-table'
import { PostgresLaunchStore } from './cache/pg-launch-sessions'

export type { LaunchSession, ILaunchContextStore, LaunchContextStoreOptions } from '@proxy-smart/auth'

/** Launch sessions belong to the tenant that created them: a launch code or session replayed on another tenant's host finds nothing. */
export class TenantScopedLaunchStore implements ILaunchContextStore {
  constructor(private readonly inner: ILaunchContextStore) {}

  async set(key: string, session: LaunchSession): Promise<void> {
    const stored = ownTenantStorageKey(key)
    if (stored) await this.inner.set(stored, session)
  }

  async get(key: string): Promise<LaunchSession | null> {
    const stored = ownTenantStorageKey(key)
    return stored ? this.inner.get(stored) : null
  }

  async update(key: string, partial: Partial<LaunchSession>): Promise<boolean> {
    const stored = ownTenantStorageKey(key)
    return stored ? this.inner.update(stored, partial) : false
  }

  async delete(key: string): Promise<boolean> {
    const stored = ownTenantStorageKey(key)
    return stored ? this.inner.delete(stored) : false
  }

  async findByAuthCode(authCodeHash: string): Promise<[string, LaunchSession] | null> {
    const found = await this.inner.findByAuthCode(authCodeHash)
    const key = found && fromTenantStorageKey(found[0])
    return found && key !== null ? [key, found[1]] : null
  }

  size(): Promise<number> {
    return this.inner.size()
  }

  dispose(): void {
    this.inner.dispose()
  }
}

/** The shared store, with this node's memory answering while the database is unreachable. */
export class OutageTolerantLaunchStore implements ILaunchContextStore {
  private readonly outage = new OutageNotice('launch session store')

  constructor(
    private readonly shared: ILaunchContextStore,
    private readonly local: ILaunchContextStore = new MemoryStore({ logger: smartLogger }),
  ) {}

  async set(key: string, session: LaunchSession): Promise<void> {
    await this.local.set(key, session)
    await this.outage.attempt('write', () => this.shared.set(key, session), undefined)
  }

  get(key: string): Promise<LaunchSession | null> {
    return this.outage.attemptOr('read', () => this.shared.get(key), () => this.local.get(key))
  }

  async update(key: string, partial: Partial<LaunchSession>): Promise<boolean> {
    const local = await this.local.update(key, partial)
    return this.outage.attempt('update', () => this.shared.update(key, partial), local)
  }

  async delete(key: string): Promise<boolean> {
    const local = await this.local.delete(key)
    return (await this.outage.attempt('delete', () => this.shared.delete(key), local)) || local
  }

  findByAuthCode(authCodeHash: string): Promise<[string, LaunchSession] | null> {
    return this.outage.attemptOr('read', () => this.shared.findByAuthCode(authCodeHash), () => this.local.findByAuthCode(authCodeHash))
  }

  size(): Promise<number> {
    return this.outage.attemptOr('count', () => this.shared.size(), () => this.local.size())
  }

  dispose(): void {
    this.local.dispose()
    this.shared.dispose()
  }
}

function createLaunchContextStore(): ILaunchContextStore {
  if (!hasDatabaseUrl()) return new MemoryStore({ logger: smartLogger })
  return new OutageTolerantLaunchStore(new PostgresLaunchStore())
}

/** Singleton instance — imported by oauth routes and smart-proxy-setup */
export const launchContextStore: ILaunchContextStore = new TenantScopedLaunchStore(createLaunchContextStore())
