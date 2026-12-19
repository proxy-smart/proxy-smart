// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, setSystemTime } from 'bun:test'
import { createClientConfigCache, type ClientLookup } from '../src/lib/smart-client-config-cache'
import { enforceClientServerAccess } from '../src/lib/client-server-access'

const FOUND: ClientLookup = {
  status: 'found',
  config: { redirectUris: ['https://app.example.org/cb'], serverAccess: { type: 'selected-servers', allowedServerIds: ['hapi-a'] } },
}

afterAll(() => setSystemTime())

describe('client config lookups while Keycloak is unavailable', () => {
  it.serial('keeps serving the last known config after its TTL when Keycloak cannot be asked', async () => {
    const start = Date.now()
    setSystemTime(new Date(start))
    const answers: ClientLookup[] = [FOUND, { status: 'unavailable', reason: 'connect timeout' }]
    let calls = 0
    const cache = createClientConfigCache(async () => answers[Math.min(calls++, answers.length - 1)])

    expect(await cache.getServerAccess('app')).toEqual({ type: 'selected-servers', allowedServerIds: ['hapi-a'] })
    setSystemTime(new Date(start + 6 * 60_000))

    const access = await cache.getServerAccess('app')
    expect(calls).toBe(2)
    expect(access).toEqual({ type: 'selected-servers', allowedServerIds: ['hapi-a'] })
    const decision = await enforceClientServerAccess({ azp: 'app', sub: 'u1' }, { identifier: 'hapi-a', name: 'HAPI A' }, {
      clientServerAccess: async () => access,
      userPersonServerIds: async () => [],
    })
    expect(decision.allowed).toBe(true)
    expect(await cache.getRegisteredRedirectUris('app')).toEqual(['https://app.example.org/cb'])
  })

  it.serial('stops serving the last known config once it is older than the max-stale window', async () => {
    const start = Date.now()
    setSystemTime(new Date(start))
    let calls = 0
    const cache = createClientConfigCache(async () => (calls++ === 0 ? FOUND : { status: 'unavailable', reason: 'down' }))

    await cache.getServerAccess('app')
    setSystemTime(new Date(start + 2 * 60 * 60_000))
    await expect(cache.getServerAccess('app')).rejects.toThrow('down')
  })

  it.serial('collapses concurrent lookups for one client into a single source call', async () => {
    setSystemTime()
    let calls = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const cache = createClientConfigCache(async () => {
      calls += 1
      await gate
      return FOUND
    })

    const lookups = Promise.all(Array.from({ length: 10 }, () => cache.getServerAccess('app')))
    release()
    const results = await lookups
    expect(calls).toBe(1)
    expect(results.every((access) => access?.type === 'selected-servers')).toBe(true)
  })
})
