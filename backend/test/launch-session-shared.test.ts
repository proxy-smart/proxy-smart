// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterAll } from 'bun:test'
import { randomUUID } from 'crypto'
import { Pool } from 'pg'
import { MemoryStore, enrichTokenResponse, handleAuthorize, handleCallback, hashAuthCode, type ILaunchContextStore } from '@proxy-smart/auth'
import { TEST_BASE_URL, makeAuthorizeDeps, makeAuthorizeParams, makeCallbackDeps, makeLaunchSession, reachesIdp, redirectOf, testProxyConfig } from '@proxy-smart/auth/testing'
import { PostgresLaunchStore } from '../src/lib/cache/pg-launch-sessions'
import { OutageTolerantLaunchStore, TenantScopedLaunchStore } from '../src/lib/launch-context-store'
import { runInTenant } from '../src/lib/tenant-context'

const url = process.env.TEST_DATABASE_URL
const pool = url ? new Pool({ connectionString: url, max: 4 }) : null
const client = () => {
  if (!pool) throw new Error('TEST_DATABASE_URL is not set')
  return pool
}

afterAll(async () => {
  await pool?.end()
})

const ACME = { realm: 'acme', origin: 'https://acme.example.org' }
const GLOBEX = { realm: 'globex', origin: 'https://globex.example.org' }

const unreachable = () => ({ query: async () => { throw new Error('connection refused') } })

/** Authorize on one node, the IdP callback on a second, the token exchange back on the first. */
async function launchAcrossNodes(nodeA: ILaunchContextStore, nodeB: ILaunchContextStore) {
  const code = `kc-${randomUUID()}`
  const started = await handleAuthorize(makeAuthorizeParams({ scope: 'openid fhirUser launch/patient patient/*.rs', state: randomUUID(), aud: `${TEST_BASE_URL}/proxy/hapi/R4` }), makeAuthorizeDeps(nodeA))
  expect(reachesIdp(started.result)).toBe(true)

  const callback = await handleCallback({ state: started.sessionKey, code }, makeCallbackDeps(nodeB, { autoResolvePatient: async () => 'p-1' }))
  expect(redirectOf(callback.result).searchParams.get('code')).toBe(code)

  expect((await nodeA.findByAuthCode(hashAuthCode(code)))?.[0]).toBe(started.sessionKey)
  const enrichment = await enrichTokenResponse(
    { tokenPayload: { sub: 'user-1' }, clientId: callback.session?.clientId, redirectUri: callback.session?.clientRedirectUri, code, grantedScope: 'launch/patient patient/*.rs' },
    { config: testProxyConfig(), store: nodeA },
  )
  expect(enrichment.patient).toBe('p-1')
  expect(await nodeB.get(started.sessionKey ?? '')).toBeNull()
}

describe('launch sessions shared between nodes', () => {
  it('finishes a launch on another node than the one that started it', async () => {
    const shared = new MemoryStore()
    const [nodeA, nodeB] = [new OutageTolerantLaunchStore(shared, new MemoryStore()), new OutageTolerantLaunchStore(shared, new MemoryStore())]
    try {
      await launchAcrossNodes(nodeA, nodeB)
    } finally {
      nodeA.dispose()
      nodeB.dispose()
    }
  })

  it('serves this node’s own sessions while the database is unreachable', async () => {
    const node = new OutageTolerantLaunchStore(new PostgresLaunchStore({ client: unreachable, purgeIntervalMs: 0 }), new MemoryStore())
    try {
      await node.set('k', makeLaunchSession({ authCodeHash: 'h' }))
      expect(await node.update('k', { patient: 'p-1' })).toBe(true)

      expect((await node.get('k'))?.patient).toBe('p-1')
      expect((await node.findByAuthCode('h'))?.[0]).toBe('k')
      expect(await node.size()).toBe(1)
      expect(await node.delete('k')).toBe(true)
      expect(await node.get('k')).toBeNull()
    } finally {
      node.dispose()
    }
  })

  it('refuses a key that names another tenant’s storage', async () => {
    const inner = new MemoryStore()
    const store = new TenantScopedLaunchStore(inner)
    try {
      await runInTenant(ACME, () => store.set('launch-1', makeLaunchSession()))

      expect(await store.get('tenant.acme.launch-1')).toBeNull()
      expect(await store.delete('tenant.acme.launch-1')).toBe(false)
      expect(await runInTenant(ACME, () => store.get('launch-1'))).not.toBeNull()
    } finally {
      store.dispose()
    }
  })
})

describe.skipIf(!url)('launch sessions on Postgres', () => {
  const node = (ttlMs?: number) => new PostgresLaunchStore({ client, purgeIntervalMs: 0, ttlMs })

  it('finishes a launch on another node than the one that started it', async () => {
    const [nodeA, nodeB] = [node(), node()]
    try {
      await launchAcrossNodes(nodeA, nodeB)
    } finally {
      nodeA.dispose()
      nodeB.dispose()
    }
  })

  it('merges an update and removes the fields it sets to undefined', async () => {
    const store = node()
    const key = randomUUID()
    try {
      await store.set(key, makeLaunchSession({ needsConsent: true, consentUserId: 'u-1', encounterOffered: ['e-1'] }))
      expect(await store.update(key, { needsConsent: false, consentUserId: undefined, patient: 'p-1' })).toBe(true)

      const session = await store.get(key)
      expect(session).toMatchObject({ needsConsent: false, patient: 'p-1', encounterOffered: ['e-1'] })
      expect(session && 'consentUserId' in session).toBe(false)
      expect(await store.update(randomUUID(), { patient: 'p-2' })).toBe(false)
    } finally {
      await store.delete(key)
      store.dispose()
    }
  })

  it('expires a session after its TTL and purges it', async () => {
    const store = node(1)
    const key = randomUUID()
    try {
      await store.set(key, makeLaunchSession({ authCodeHash: key }))
      await Bun.sleep(5)

      expect(await store.get(key)).toBeNull()
      expect(await store.findByAuthCode(key)).toBeNull()
      expect(await store.update(key, { patient: 'p-1' })).toBe(false)
      await store.purge()
      expect((await client().query('SELECT 1 FROM smart_launch_session WHERE session_key = $1', [key])).rowCount).toBe(0)
    } finally {
      store.dispose()
    }
  })

  it('keeps a shared session in the tenant that created it', async () => {
    const [nodeA, nodeB] = [new TenantScopedLaunchStore(node()), new TenantScopedLaunchStore(node())]
    const key = randomUUID()
    const codeHash = hashAuthCode(key)
    try {
      await runInTenant(ACME, () => nodeA.set(key, makeLaunchSession({ authCodeHash: codeHash })))

      expect(await runInTenant(ACME, () => nodeB.get(key))).not.toBeNull()
      expect(await runInTenant(GLOBEX, () => nodeB.get(key))).toBeNull()
      expect(await nodeB.get(key)).toBeNull()
      expect(await nodeB.get(`tenant.acme.${key}`)).toBeNull()
      expect(await runInTenant(GLOBEX, () => nodeB.findByAuthCode(codeHash))).toBeNull()
      expect((await runInTenant(ACME, () => nodeB.findByAuthCode(codeHash)))?.[0]).toBe(key)
    } finally {
      await runInTenant(ACME, () => nodeA.delete(key))
      nodeA.dispose()
      nodeB.dispose()
    }
  })

  it('discards a row that is not a launch session', async () => {
    const store = node()
    const key = randomUUID()
    try {
      await store.set(key, makeLaunchSession())
      await client().query(`UPDATE smart_launch_session SET session = session || '{"createdAt":"yesterday"}' WHERE session_key = $1`, [key])

      expect(await store.get(key)).toBeNull()
    } finally {
      await store.delete(key)
      store.dispose()
    }
  })
})
