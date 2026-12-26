// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { registerTenantResolver, tenantContextPlugin } from '../src/lib/tenant-resolver'
import { currentTenant, runInTenant } from '../src/lib/tenant-context'
import { tenantScoped } from '../src/lib/tenant-scoped'
import { createMonitoringWebSocket, TOKEN_ENDED_CLOSE_CODE } from '../src/routes/websocket-factory'
import type { MonitoringLogger } from '../src/lib/events/journal'
import { z } from 'zod'

const SocketMessage = z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) })

type Event = { type: string; timestamp: string; realm: string }

class RealmJournal implements MonitoringLogger<Event, { realm: string }> {
  private readonly realm = currentTenant()?.realm ?? 'deployment'
  private listeners: ((event: Event) => void)[] = []
  getRecentEvents(): Event[] {
    return [{ type: 'token', timestamp: new Date().toISOString(), realm: this.realm }]
  }
  getAnalytics(): { realm: string } {
    return { realm: this.realm }
  }
  subscribe(cb: (event: Event) => void): () => void {
    this.listeners.push(cb)
    return () => { this.listeners = this.listeners.filter((listener) => listener !== cb) }
  }
  subscribeAnalytics(): () => void {
    return () => {}
  }
  get listenerCount(): number {
    return this.listeners.length
  }
}

const ACME = { realm: 'acme', origin: 'http://acme.localhost' }

let unregister: () => void
beforeAll(() => {
  unregister = registerTenantResolver({
    resolve: (request) => new URL(request.url).hostname === 'acme.localhost' ? { tenant: ACME } : 'default',
    list: async () => [],
  })
})
afterAll(() => unregister())

async function connect(accepts: (token: string) => boolean = () => true) {
  const authenticatedIn: (string | null)[] = []
  const journal = tenantScoped(() => new RealmJournal())
  const { plugin } = createMonitoringWebSocket<Event, { realm: string }>({
    prefix: '/monitoring',
    channel: 'Test',
    tag: 'test',
    metricsLogger: journal,
    subscriptionTypes: ['events'],
    applyEventFilters: (events) => events,
    executeControlAction: async () => ({}),
    authenticate: async (token) => {
      if (!accepts(token)) throw new Error('token not accepted')
      authenticatedIn.push(currentTenant()?.realm ?? null)
    },
  })
  const app = new Elysia().use(tenantContextPlugin).use(plugin).listen(0)
  const port = app.server?.port
  const ws = new WebSocket(`ws://127.0.0.1:${port}/monitoring/websocket`, { headers: { host: `acme.localhost:${port}` } } as unknown as string[])
  const messages: { type: string; data: Record<string, unknown> }[] = []
  const waiters: { type: string; resolve: (data: Record<string, unknown>) => void }[] = []
  ws.addEventListener('message', (event) => {
    const message = SocketMessage.parse(JSON.parse(String(event.data)))
    messages.push(message)
    for (const waiter of waiters.filter((w) => w.type === message.type)) waiter.resolve(message.data)
  })
  const next = (type: string) => new Promise<Record<string, unknown>>((resolve) => {
    const seen = messages.find((m) => m.type === type)
    if (seen) resolve(seen.data)
    else waiters.push({ type, resolve })
  })
  const closedWith = new Promise<number>((resolve) => ws.addEventListener('close', (event) => resolve(event.code)))
  const { clientId } = await next('welcome')
  const send = (message: Record<string, unknown>) => ws.send(JSON.stringify({ ...message, clientId }))
  const close = async () => {
    if (ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => { ws.addEventListener('close', () => resolve()); ws.close() })
    }
  }
  const stop = async () => {
    await close()
    await app.stop(true)
  }
  return { send, next, messages, closedWith, authenticatedIn, journal, close, stop }
}

describe('monitoring WebSocket on a tenant host', () => {
  it('authenticates and answers inside the tenant the connection was opened on', async () => {
    const { send, next, authenticatedIn, stop } = await connect()
    send({ type: 'auth', token: 'tenant-admin-token' })
    await next('auth_success')
    send({ type: 'subscribe', data: { subscriptionType: 'events' } })
    const { events } = await next('events_data')
    await stop()
    expect([...new Set(authenticatedIn)]).toEqual(['acme'])
    expect(events).toEqual([expect.objectContaining({ realm: 'acme' })])
  })

  it('stops listening to the journal when the connection closes', async () => {
    const { send, next, journal, close, stop } = await connect()
    const listeners = () => runInTenant(ACME, () => journal.listenerCount)
    send({ type: 'auth', token: 'tenant-admin-token' })
    await next('auth_success')
    send({ type: 'subscribe', data: { subscriptionType: 'events' } })
    send({ type: 'subscribe', data: { subscriptionType: 'events' } })
    await next('subscription_confirmed')
    await Bun.sleep(50)
    expect(listeners()).toBe(1)
    await close()
    await Bun.sleep(50)
    const afterClose = listeners()
    await stop()
    expect(afterClose).toBe(0)
  })
})

describe('monitoring WebSocket after its token ends', () => {
  const unsignedToken = (claims: Record<string, unknown>) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`

  it('closes the channel when the token it authenticated with reaches its expiry', async () => {
    const { send, next, closedWith, stop } = await connect()
    send({ type: 'auth', token: unsignedToken({ exp: Math.floor(Date.now() / 1000) - 1 }) })
    await next('auth_success')
    expect(await closedWith).toBe(TOKEN_ENDED_CLOSE_CODE)
    await stop()
  })

  it('closes the channel on the next message once the token is no longer accepted, and answers it nothing', async () => {
    let revoked = false
    const { send, next, messages, closedWith, stop } = await connect(() => !revoked)
    send({ type: 'auth', token: unsignedToken({}) })
    await next('auth_success')
    revoked = true
    send({ type: 'subscribe', data: { subscriptionType: 'events' } })
    expect(await closedWith).toBe(TOKEN_ENDED_CLOSE_CODE)
    expect(messages.map((m) => m.type)).not.toContain('subscription_confirmed')
    await stop()
  })
})

