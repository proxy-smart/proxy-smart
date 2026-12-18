// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * MemoryStore Tests
 *
 * In-memory SMART launch context session store:
 * - Basic CRUD operations (set, get, update, delete)
 * - TTL-based expiration
 * - Lookup by authorization code hash
 * - Cleanup of expired entries
 * - Dispose (shutdown)
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test'

import { MemoryStore } from './memory'
import { makeLaunchSession } from '../test-fixtures'

const SESSION = {
  clientRedirectUri: 'http://localhost:5176/callback',
  clientState: 'abc123',
  clientId: 'patient-portal',
  scope: 'launch/patient openid fhirUser patient/*.read',
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('MemoryStore', () => {
  let store: MemoryStore

  beforeEach(() => {
    // Short TTL and no auto-cleanup for tests
    store = new MemoryStore({ ttlMs: 5000, cleanupIntervalMs: 999_999 })
  })

  afterEach(() => {
    store.dispose()
  })

  describe('set and get', () => {
    it('stores and retrieves a session', async () => {
      const session = makeLaunchSession(SESSION)
      await store.set('key-1', session)

      const retrieved = await store.get('key-1')
      expect(retrieved).not.toBeNull()
      expect(retrieved!.clientId).toBe('patient-portal')
      expect(retrieved!.clientRedirectUri).toBe('http://localhost:5176/callback')
      expect(retrieved!.clientState).toBe('abc123')
    })

    it('returns null for non-existent key', async () => {
      expect(await store.get('non-existent')).toBeNull()
    })

    it('stores multiple sessions independently', async () => {
      await store.set('key-a', makeLaunchSession({ ...SESSION, clientId: 'app-a' }))
      await store.set('key-b', makeLaunchSession({ ...SESSION, clientId: 'app-b' }))

      expect((await store.get('key-a'))!.clientId).toBe('app-a')
      expect((await store.get('key-b'))!.clientId).toBe('app-b')
    })

    it('overwrites existing key', async () => {
      await store.set('key-1', makeLaunchSession({ ...SESSION, clientId: 'old' }))
      await store.set('key-1', makeLaunchSession({ ...SESSION, clientId: 'new' }))

      expect((await store.get('key-1'))!.clientId).toBe('new')
    })
  })

  describe('TTL expiration', () => {
    it('returns null for expired session', async () => {
      // Use a very short TTL
      const shortStore = new MemoryStore({ ttlMs: 1, cleanupIntervalMs: 999_999 })
      await shortStore.set('key-1', makeLaunchSession(SESSION))

      // Wait for expiration (1ms TTL)
      const start = Date.now()
      while (Date.now() - start < 5) {
        // busy wait to ensure expiry
      }

      expect(await shortStore.get('key-1')).toBeNull()
      shortStore.dispose()
    })

    it('returns session before TTL expires', async () => {
      await store.set('key-1', makeLaunchSession(SESSION))
      // TTL is 5000ms, should be available immediately
      expect(await store.get('key-1')).not.toBeNull()
    })
  })

  describe('update', () => {
    it('updates existing session with partial data', async () => {
      await store.set('key-1', makeLaunchSession(SESSION))

      const updated = await store.update('key-1', {
        patient: 'test-patient',
        encounter: 'Encounter/123',
        needsPatientPicker: false,
      })

      expect(updated).toBe(true)
      const session = (await store.get('key-1'))!
      expect(session.patient).toBe('test-patient')
      expect(session.encounter).toBe('Encounter/123')
      expect(session.needsPatientPicker).toBe(false)
      // Original fields preserved
      expect(session.clientId).toBe('patient-portal')
    })

    it('returns false for non-existent key', async () => {
      expect(await store.update('ghost', { patient: 'P/1' })).toBe(false)
    })

    it('returns false for expired session', async () => {
      const shortStore = new MemoryStore({ ttlMs: 1, cleanupIntervalMs: 999_999 })
      await shortStore.set('key-1', makeLaunchSession(SESSION))

      const start = Date.now()
      while (Date.now() - start < 5) { /* busy-wait for TTL expiry */ }

      expect(await shortStore.update('key-1', { patient: 'P/1' })).toBe(false)
      shortStore.dispose()
    })
  })

  describe('delete', () => {
    it('removes a session', async () => {
      await store.set('key-1', makeLaunchSession(SESSION))
      expect(await store.delete('key-1')).toBe(true)
      expect(await store.get('key-1')).toBeNull()
    })

    it('returns false for non-existent key', async () => {
      expect(await store.delete('ghost')).toBe(false)
    })
  })

  describe('findByAuthCode', () => {
    it('finds the session holding the code hash', async () => {
      await store.set('key-a', makeLaunchSession({ ...SESSION, authCodeHash: 'hash-a' }))
      await store.set('key-b', makeLaunchSession({ ...SESSION, clientId: 'app-b', authCodeHash: 'hash-b' }))

      const result = await store.findByAuthCode('hash-b')
      expect(result![0]).toBe('key-b')
      expect(result![1].clientId).toBe('app-b')
    })

    it('returns null when no session holds the code hash', async () => {
      await store.set('key-a', makeLaunchSession({ ...SESSION, authCodeHash: 'hash-a' }))
      expect(await store.findByAuthCode('hash-z')).toBeNull()
    })

    it('skips expired sessions', async () => {
      const shortStore = new MemoryStore({ ttlMs: 1, cleanupIntervalMs: 999_999 })
      await shortStore.set('key-expired', makeLaunchSession({ ...SESSION, authCodeHash: 'hash-x' }))

      const start = Date.now()
      while (Date.now() - start < 5) { /* busy-wait for TTL expiry */ }

      expect(await shortStore.findByAuthCode('hash-x')).toBeNull()
      shortStore.dispose()
    })

    it('finds a hash recorded by an update', async () => {
      await store.set('key-1', makeLaunchSession(SESSION))
      await store.update('key-1', { authCodeHash: 'hash-1' })

      expect((await store.findByAuthCode('hash-1'))![0]).toBe('key-1')
    })
  })

  describe('size', () => {
    it('returns 0 for empty store', async () => {
      expect(await store.size()).toBe(0)
    })

    it('returns correct count after inserts', async () => {
      await store.set('k1', makeLaunchSession(SESSION))
      await store.set('k2', makeLaunchSession(SESSION))
      await store.set('k3', makeLaunchSession(SESSION))
      expect(await store.size()).toBe(3)
    })

    it('includes expired entries in raw count', async () => {
      // size() returns Map.size which includes expired entries until cleanup
      const shortStore = new MemoryStore({ ttlMs: 1, cleanupIntervalMs: 999_999 })
      await shortStore.set('k1', makeLaunchSession(SESSION))

      const start = Date.now()
      while (Date.now() - start < 5) { /* busy-wait for TTL expiry */ }

      // size() reports map size (expired entry not yet cleaned)
      expect(await shortStore.size()).toBe(1)
      shortStore.dispose()
    })
  })

  describe('dispose', () => {
    it('clears all entries', async () => {
      await store.set('k1', makeLaunchSession(SESSION))
      await store.set('k2', makeLaunchSession(SESSION))
      store.dispose()
      expect(await store.size()).toBe(0)
    })

    it('can be called multiple times safely', async () => {
      store.dispose()
      store.dispose() // no-op, should not throw
    })
  })
})
