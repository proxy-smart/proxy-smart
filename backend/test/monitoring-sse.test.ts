// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { createSseStream, type SseSource } from '../src/routes/monitoring/sse'

function countingSource() {
  const state = { subscribed: 0, unsubscribed: 0, emit: (_payload: string) => {} }
  const source: SseSource<string> = {
    subscribe: (emit) => {
      state.subscribed++
      state.emit = emit
      return () => { state.unsubscribed++ }
    },
    initial: () => ({ type: 'snapshot' }),
  }
  return { source, state }
}

const decoder = new TextDecoder()

async function readFrame(reader: ReadableStreamDefaultReader<unknown>): Promise<string> {
  const { value } = await reader.read()
  if (!(value instanceof Uint8Array)) throw new Error('the stream ended without a frame')
  return decoder.decode(value)
}

describe('createSseStream', () => {
  it('sends the initial frame and then what the source publishes', async () => {
    const { source, state } = countingSource()
    const reader = createSseStream(source).getReader()
    state.emit('hello')
    const first = await readFrame(reader)
    const second = await readFrame(reader)
    expect(first).toBe('data: {"type":"snapshot"}\n\n')
    expect(second).toBe('data: "hello"\n\n')
    await reader.cancel()
  })

  it('unsubscribes as soon as the client goes away', async () => {
    const { source, state } = countingSource()
    const stream = createSseStream(source)
    expect(state.subscribed).toBe(1)
    await stream.cancel()
    expect(state.unsubscribed).toBe(1)
  })

  it('unsubscribes once even when cancelled and then published to', async () => {
    const { source, state } = countingSource()
    const stream = createSseStream(source)
    await stream.cancel()
    state.emit('late')
    expect(state.unsubscribed).toBe(1)
  })

  it('waits for an initial frame that is still being completed, and subscribes after it', async () => {
    const { source, state } = countingSource()
    const reader = createSseStream({ ...source, initial: () => Promise.resolve({ type: 'named' }) }).getReader()
    expect(state.subscribed).toBe(0)
    expect(await readFrame(reader)).toBe('data: {"type":"named"}\n\n')
    expect(state.subscribed).toBe(1)
    await reader.cancel()
  })
})
