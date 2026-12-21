// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { TenantTtlCache } from '../src/lib/cache/tenant-ttl-cache'
import { TenantMap } from '../src/lib/cache/tenant-map'
import { runInTenant } from '../src/lib/tenant-context'

const inTenant = <T>(realm: string, fn: () => T) => runInTenant({ realm, origin: `https://${realm}.example.org` }, fn)

describe('TenantTtlCache', () => {
  it('never answers one tenant with another tenant entry under the same key', () => {
    const cache = new TenantTtlCache<string>({ ttlMs: 60_000 })
    inTenant('acme', () => cache.set('growth-chart', 'acme launch url'))
    inTenant('globex', () => cache.set('growth-chart', 'globex launch url'))

    expect(inTenant('acme', () => cache.get('growth-chart'))).toBe('acme launch url')
    expect(inTenant('globex', () => cache.get('growth-chart'))).toBe('globex launch url')
    expect(inTenant('initech', () => cache.has('growth-chart'))).toBe(false)
  })

  it('loads once per tenant even when keys repeat', async () => {
    const cache = new TenantTtlCache<string>({ ttlMs: 60_000 })
    const loads: string[] = []
    const load = (realm: string) => inTenant(realm, () => cache.getOrLoad('clients', async () => { loads.push(realm); return realm }))

    expect(await Promise.all([load('acme'), load('globex'), load('acme')])).toEqual(['acme', 'globex', 'acme'])
    expect(loads.sort()).toEqual(['acme', 'globex'])
  })

  it('clears, lists and counts only the current tenant', () => {
    const cache = new TenantTtlCache<number>({ ttlMs: 60_000 })
    inTenant('acme', () => { cache.set('a', 1); cache.set('b', 2) })
    inTenant('globex', () => cache.set('a', 3))

    expect(inTenant('acme', () => cache.keys().sort())).toEqual(['a', 'b'])
    expect(inTenant('acme', () => cache.values().sort())).toEqual([1, 2])
    expect(inTenant('globex', () => cache.size)).toBe(1)

    inTenant('acme', () => cache.clear())
    expect(inTenant('acme', () => cache.size)).toBe(0)
    expect(inTenant('globex', () => cache.get('a'))).toBe(3)
  })
})

describe('TenantMap', () => {
  it('scopes lookups, iteration and clear to the current tenant', () => {
    const map = new TenantMap<string>()
    inTenant('acme', () => map.set('server-0|p1', 'acme'))
    inTenant('globex', () => map.set('server-0|p1', 'globex'))

    expect(inTenant('acme', () => map.get('server-0|p1'))).toBe('acme')
    expect(inTenant('acme', () => Array.from(map))).toEqual([['server-0|p1', 'acme']])

    inTenant('acme', () => map.clear())
    expect(inTenant('acme', () => map.size)).toBe(0)
    expect(inTenant('globex', () => map.get('server-0|p1'))).toBe('globex')
  })

  it('drops matching entries of every tenant for work outside a request, and keeps the rest', () => {
    const map = new TenantMap<number>()
    inTenant('acme', () => { map.set('server-0|p1', 1); map.set('server-1|p1', 2) })
    inTenant('globex', () => map.set('server-0|p2', 3))

    map.deleteInEveryTenant((key) => key.startsWith('server-0|'))

    expect(inTenant('acme', () => map.keys())).toEqual(['server-1|p1'])
    expect(inTenant('globex', () => map.size)).toBe(0)
  })
})
