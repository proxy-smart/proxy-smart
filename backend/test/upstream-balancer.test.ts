// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, describe, expect, it } from 'bun:test'
import { UpstreamBalancer } from '../src/lib/upstream-balancer'

const HOST = 'hapi.fhir.internal'
const FIRST = '127.0.0.1'
const SECOND = '127.0.0.2'
const SLOW_REFUSAL_MS = 30_000

const running: ReturnType<typeof Bun.serve>[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.stop(true)))
})

interface Replica { hits: number; hosts: Set<string | null>; port: number }

function replica(hostname: string, port = 0, delayMs = 0): Replica {
  const seen: Replica = { hits: 0, hosts: new Set(), port }
  const server = Bun.serve({
    hostname,
    port,
    fetch: async (req) => {
      seen.hits += 1
      seen.hosts.add(req.headers.get('host'))
      await Bun.sleep(delayMs)
      return new Response(await req.text())
    },
  })
  running.push(server)
  return Object.assign(seen, { port: server.port })
}

async function balancer(...addresses: string[]): Promise<UpstreamBalancer> {
  const ready = new UpstreamBalancer({ resolve: async () => addresses })
  await ready.refresh(HOST)
  return ready
}

function recorder() {
  const urls: string[] = []
  return { urls, send: async (url: string) => { urls.push(url); return new Response('ok') } }
}

async function load(target: UpstreamBalancer, port: number, clients: number, rounds: number): Promise<void> {
  await Promise.all(Array.from({ length: clients }, async () => {
    for (let i = 0; i < rounds; i += 1) await (await target.fetch(`http://${HOST}:${port}/Patient`)).text()
  }))
}

describe('requests to an upstream with several replicas', () => {
  it.serial('spreads over every address and keeps the name in the Host header', async () => {
    const first = replica(FIRST)
    const second = replica(SECOND, first.port)
    await load(await balancer(FIRST, SECOND), first.port, 10, 10)
    expect(first.hits + second.hits).toBe(100)
    expect(Math.min(first.hits, second.hits)).toBeGreaterThanOrEqual(40)
    expect([...first.hosts, ...second.hosts]).toEqual([`${HOST}:${first.port}`, `${HOST}:${first.port}`])
  })

  it.serial('sends less to a replica that answers slowly', async () => {
    const slow = replica(FIRST, 0, 40)
    const quick = replica(SECOND, slow.port)
    await load(await balancer(FIRST, SECOND), slow.port, 6, 20)
    expect(quick.hits).toBeGreaterThan(slow.hits * 2)
  })

  it.serial('moves a request, a write included, to the next address when one refuses the connection', async () => {
    const only = replica(FIRST)
    const target = await balancer(SECOND, FIRST)
    for (let i = 0; i < 4; i += 1) {
      const answer = await target.fetch(`http://${HOST}:${only.port}/Patient`, { method: 'POST', body: `body ${i}` })
      expect(await answer.text()).toBe(`body ${i}`)
    }
    expect(only.hits).toBe(4)
  }, SLOW_REFUSAL_MS)

  it.serial('fails with the connection error once no address is left', async () => {
    const gone = replica(FIRST)
    await running.pop()?.stop(true)
    await expect((await balancer(FIRST, SECOND)).fetch(`http://${HOST}:${gone.port}/Patient`)).rejects.toThrow()
  }, SLOW_REFUSAL_MS)

  it.serial('never waits for a lookup', async () => {
    const { urls, send } = recorder()
    const target = new UpstreamBalancer({ resolve: () => new Promise(() => {}), send })
    await target.fetch(`http://${HOST}/Patient`)
    expect(urls).toEqual([`http://${HOST}/Patient`])
  })

  it.serial('keeps the known addresses when a later lookup fails', async () => {
    const { urls, send } = recorder()
    let lookups = 0
    const resolve = async () => {
      lookups += 1
      if (lookups > 1) throw new Error('no answer')
      return [FIRST, SECOND]
    }
    const target = new UpstreamBalancer({ resolve, send, refreshMs: 200 })
    await target.refresh(HOST)
    await Bun.sleep(250)
    await target.refresh(HOST)
    await target.fetch(`http://${HOST}/Patient`)
    expect(lookups).toBe(2)
    expect([`http://${FIRST}/Patient`, `http://${SECOND}/Patient`]).toContain(urls[0])
  })

  it.serial('leaves a name with a public or a single address to fetch', async () => {
    for (const addresses of [['203.0.113.7', '8.8.8.8'], [FIRST], []]) {
      const { urls, send } = recorder()
      const target = new UpstreamBalancer({ resolve: async () => addresses, send })
      await target.refresh(HOST)
      await target.fetch(`http://${HOST}/Patient`)
      expect(urls).toEqual([`http://${HOST}/Patient`])
    }
  })
})
