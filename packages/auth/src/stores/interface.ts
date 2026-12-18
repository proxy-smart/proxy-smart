/**
 * @proxy-smart/auth — Launch Context Store Interface
 *
 * Defines the contract for session stores. Ships with MemoryStore; a store shared by several
 * instances (Postgres, Redis) implements the same asynchronous interface.
 */

import type { LaunchSession } from '../types'

export interface LaunchContextStoreOptions {
  /** TTL in milliseconds (default: 600_000 = 10 minutes) */
  ttlMs?: number
  /** Interval for expired entry cleanup in ms (default: 60_000) */
  cleanupIntervalMs?: number
}

export interface ILaunchContextStore {
  /** Store a new session. */
  set(key: string, session: LaunchSession): Promise<void>
  /** Retrieve a session by key. Resolves null if not found or expired. */
  get(key: string): Promise<LaunchSession | null>
  /** Update an existing session (partial merge; a key set to undefined is removed). */
  update(key: string, partial: Partial<LaunchSession>): Promise<boolean>
  /** Delete a session (consumed after token exchange). */
  delete(key: string): Promise<boolean>
  /** The live session whose `authCodeHash` matches, as [key, session], or null. */
  findByAuthCode(authCodeHash: string): Promise<[string, LaunchSession] | null>
  /** Number of active sessions (for monitoring). */
  size(): Promise<number>
  /** Shutdown the store (cleanup timers, close connections). */
  dispose(): void
}
