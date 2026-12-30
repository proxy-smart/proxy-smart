// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPublicAddress, type HostResolver } from '@proxy-smart/auth'
import { TtlCache } from './cache/ttl-cache'
import { isErrnoException } from './type-guards'

interface Address {
  ip: string
  inFlight: number
}

export interface UpstreamBalancerOptions {
  resolve?: HostResolver
  refreshMs?: number
  send?: (url: string, init: BunFetchRequestInit) => Promise<Response>
}

const PROXY_VARIABLES = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']

const systemResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)

/** The connection was never opened, so the request can go to another address whatever its method. */
function neverConnected(error: unknown): boolean {
  return isErrnoException(error) && (error.code === 'ConnectionRefused' || error.code === 'ECONNREFUSED')
}

/**
 * Spreads requests over the private addresses an upstream's name resolves to, each to the one with the fewest open
 * requests. Fetch alone keeps every connection on one address. Lookups run in the background and never hold up a request.
 */
export class UpstreamBalancer {
  private readonly pools: TtlCache<Address[]>
  private readonly lookedUp: TtlCache<true>
  private readonly resolve: HostResolver
  private readonly send: NonNullable<UpstreamBalancerOptions['send']>
  private turn = 0

  constructor({ resolve = systemResolver, refreshMs = 5_000, send = (url, init) => fetch(url, init) }: UpstreamBalancerOptions = {}) {
    this.resolve = resolve
    this.send = send
    this.lookedUp = new TtlCache({ ttlMs: refreshMs, maxEntries: 1000 })
    this.pools = new TtlCache({ ttlMs: refreshMs * 3, maxEntries: 1000 })
  }

  async fetch(url: string, init: BunFetchRequestInit = {}): Promise<Response> {
    const target = new URL(url)
    const { host, hostname } = target
    const pool = this.poolOf(hostname)
    if (!pool) return this.send(url, init)

    const headers = new Headers(init.headers)
    headers.set('Host', host)
    const tls = target.protocol === 'https:' ? { ...init.tls, serverName: hostname } : init.tls
    for (;;) {
      const address = this.leastBusy(pool)
      if (!address) return this.send(url, init)
      target.hostname = isIP(address.ip) === 6 ? `[${address.ip}]` : address.ip
      address.inFlight += 1
      try {
        return await this.send(target.href, { ...init, headers, ...(tls && { tls }) })
      } catch (error) {
        if (!neverConnected(error) || init.body instanceof ReadableStream) throw error
        const refused = pool.indexOf(address)
        if (refused >= 0) pool.splice(refused, 1)
        if (pool.length === 0) throw error
      } finally {
        address.inFlight -= 1
      }
    }
  }

  /** Looks the name up unless that happened recently. A failed lookup leaves the known addresses in use until they expire. */
  async refresh(hostname: string): Promise<void> {
    await this.lookedUp.getOrLoad(hostname, async () => {
      const found = await this.resolve(hostname).catch(() => null)
      if (!found) return true
      const ips = found.filter((ip) => isIP(ip) === isIP(found[0]))
      if (ips.length < 2 || ips.some(isPublicAddress)) {
        this.pools.delete(hostname)
        return true
      }
      const before = this.pools.get(hostname) ?? []
      this.pools.set(hostname, ips.map((ip) => before.find((address) => address.ip === ip) ?? { ip, inFlight: 0 }))
      return true
    })
  }

  private leastBusy(pool: readonly Address[]): Address | undefined {
    this.turn = (this.turn + 1) % Number.MAX_SAFE_INTEGER
    let best: Address | undefined
    for (let i = 0; i < pool.length; i += 1) {
      const candidate = pool[(this.turn + i) % pool.length]
      if (!best || candidate.inFlight < best.inFlight) best = candidate
    }
    return best
  }

  private poolOf(hostname: string): Address[] | undefined {
    if (hostname === 'localhost' || isIP(hostname.replace(/^\[|\]$/g, '')) || PROXY_VARIABLES.some((name) => process.env[name])) return undefined
    if (!this.lookedUp.has(hostname)) void this.refresh(hostname)
    return this.pools.get(hostname)
  }
}

export const upstreamBalancer = new UpstreamBalancer()
