// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord, optionalString, parseJson } from '@proxy-smart/guards'

/** Monitoring channels the published API does not list, and what each answer grants. */
export const CHANNELS = ['/oauth/monitoring/websocket', '/consent/monitoring/websocket']
export const GRANTED = ['auth_success', 'events_data', 'analytics_data', 'subscription_confirmed', 'filter_updated', 'control_result']
export const ASKS = [
  { type: 'subscribe', data: { subscriptionType: 'events' } },
  { type: 'subscribe', data: { subscriptionType: 'analytics' } },
  { type: 'filter', data: { filters: { eventTypes: ['LOGIN'] } } },
  { type: 'control', data: { action: 'export_logs' } },
]
/** The event streams over SSE, for the same journals the channels carry. */
export const STREAMS = ['/admin/monitoring/oauth/events/stream', '/admin/monitoring/consent/events/stream']

const wsUrl = (node: string, path: string) => `${node.replace(/^http/, 'ws')}${path}`
const typeOf = (data: string): string => {
  const message = parseJson(data)
  return isRecord(message) ? (optionalString(message.type) ?? 'untyped') : 'unreadable'
}

export interface Received {
  type: string
  at: number
}

/** The type of every message a monitoring channel sends while the messages go out one by one, each after the answer to the last. */
export async function channelAnswers(node: string, path: string, messages: unknown[]): Promise<string[]> {
  const ws = new WebSocket(wsUrl(node, path))
  const types: string[] = []
  let answered = () => {}
  const answer = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${path} on ${node} sent nothing`)), 10_000)
    answered = () => {
      clearTimeout(timer)
      resolve()
    }
  })
  ws.addEventListener('message', (event) => {
    types.push(typeOf(String(event.data)))
    answered()
  })
  try {
    await answer()
    for (const message of messages) {
      const next = answer()
      ws.send(JSON.stringify(message))
      await next
      await Bun.sleep(200)
    }
    return types
  } finally {
    ws.close()
  }
}

/** A channel left open after it subscribed to events, sending nothing more: what it receives and when, and how it closes. */
export class OpenChannel {
  readonly received: Received[] = []
  readonly closed: Promise<number>

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => this.received.push({ type: typeOf(String(event.data)), at: Date.now() }))
    this.closed = new Promise((resolve) => ws.addEventListener('close', (event) => resolve(event.code)))
  }

  static async subscribed(node: string, path: string, token: string): Promise<OpenChannel> {
    const channel = new OpenChannel(new WebSocket(wsUrl(node, path)))
    await channel.until('welcome')
    channel.ws.send(JSON.stringify({ type: 'auth', token }))
    await channel.until('auth_success')
    channel.ws.send(JSON.stringify(ASKS[0]))
    await channel.until('subscription_confirmed')
    return channel
  }

  typesSince(at: number): string[] {
    return this.received.filter((message) => message.at >= at).map((message) => message.type)
  }

  async until(type: string, boundMs = 10_000): Promise<void> {
    const started = Date.now()
    while (!this.received.some((message) => message.type === type)) {
      if (Date.now() - started > boundMs) throw new Error(`no ${type} within ${boundMs} ms: ${this.received.map((m) => m.type).join(', ')}`)
      await Bun.sleep(50)
    }
  }

  close(): void {
    this.ws.close()
  }
}

/** An SSE stream read in the background: the type of each data frame and when it came, and whether the server ended it. */
export class OpenStream {
  readonly received: Received[] = []
  ended = false
  status = 0
  private readonly abort = new AbortController()

  static async open(node: string, path: string, token: string): Promise<OpenStream> {
    const stream = new OpenStream()
    const res = await fetch(`${node}${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, signal: stream.abort.signal })
    stream.status = res.status
    if (res.body) void stream.read(res.body.getReader())
    return stream
  }

  private async read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) if (frame.startsWith('data: ')) this.received.push({ type: typeOf(frame.slice(6)), at: Date.now() })
      }
      this.ended = true
    } catch {
      this.ended = !this.abort.signal.aborted
    }
  }

  /** Data frames from `at` on; the connection message and keepalives carry nothing. */
  dataSince(at: number): string[] {
    return this.received.filter((frame) => frame.at >= at && frame.type !== 'keepalive' && frame.type !== 'connection').map((frame) => frame.type)
  }

  close(): void {
    this.abort.abort()
  }
}
