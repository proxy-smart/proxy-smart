// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { registerTenantResolver, tenantContextPlugin } from '../src/lib/tenant-resolver'
import { currentTenant, runInTenant } from '../src/lib/tenant-context'
import { tenantScoped } from '../src/lib/tenant-scoped'
import { createMonitoringWebSocket } from '../src/routes/websocket-factory'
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

async function connect() {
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
    authenticate: async () => { authenticatedIn.push(currentTenant()?.realm ?? null) },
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
  return { send, next, authenticatedIn, journal, close, stop }
}

describe('monitoring WebSocket on a tenant host', () => {
  it('authenticates and answers inside the tenant the connection was opened on', async () => {
    const { send, next, authenticatedIn, stop } = await connect()
    send({ type: 'auth', token: 'tenant-admin-token' })
    await next('auth_success')
    send({ type: 'subscribe', data: { subscriptionType: 'events' } })
    const { events } = await next('events_data')
    await stop()
    expect(authenticatedIn).toEqual(['acme'])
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
