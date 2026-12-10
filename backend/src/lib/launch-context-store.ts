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
 * The implementation is @proxy-smart/auth's MemoryStore, which is what the library's
 * own authorize/callback/token handlers write through. This module only binds it to
 * the backend logger and exposes the process singleton. Swap in a Redis-backed
 * ILaunchContextStore here for multi-node deployments.
 */

import { MemoryStore, type ILaunchContextStore, type LaunchSession } from '@proxy-smart/auth'
import { smartLogger } from './smart-logger'
import { tenantKey } from './tenant-context'

export type { LaunchSession, ILaunchContextStore, LaunchContextStoreOptions } from '@proxy-smart/auth'

/** Launch sessions belong to the tenant that created them: a launch code or session replayed on another tenant's host finds nothing. */
class TenantScopedLaunchStore implements ILaunchContextStore {
  constructor(private readonly inner: ILaunchContextStore) {}

  set(key: string, session: LaunchSession): void {
    this.inner.set(tenantKey(key), session)
  }

  get(key: string): LaunchSession | null {
    return this.inner.get(tenantKey(key))
  }

  update(key: string, partial: Partial<LaunchSession>): boolean {
    return this.inner.update(tenantKey(key), partial)
  }

  delete(key: string): boolean {
    return this.inner.delete(tenantKey(key))
  }

  find(predicate: (session: LaunchSession, key: string) => boolean): [string, LaunchSession] | null {
    const prefix = tenantKey('')
    const found = this.inner.find((session, key) => key.startsWith(prefix) && predicate(session, key.slice(prefix.length)))
    return found ? [found[0].slice(prefix.length), found[1]] : null
  }

  size(): number {
    return this.inner.size()
  }

  dispose(): void {
    this.inner.dispose()
  }
}

/** Singleton instance — imported by oauth routes and smart-proxy-setup */
export const launchContextStore: ILaunchContextStore = new TenantScopedLaunchStore(new MemoryStore({ logger: smartLogger }))
