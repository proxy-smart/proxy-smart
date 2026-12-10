// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { appendFile, readFile, rename, writeFile } from 'fs/promises'
import { createReadStream, existsSync } from 'fs'
import { createInterface } from 'readline'
import { isErrnoException } from '../type-guards'

/** Minimum shape the journal needs to persist, order and window an event. */
export interface JournalEvent {
  id: string
  timestamp: string
}

/** The log channels of ../logger, structurally. */
export interface JournalLogChannel {
  error(message: string, data?: Record<string, unknown>, error?: Error): void
  warn(message: string, data?: Record<string, unknown>): void
  info(message: string, data?: Record<string, unknown>): void
  debug(message: string, data?: Record<string, unknown>): void
}

/** How a store recognises and cleans an event; both run on every event read back. */
export interface JournalCodec<TEvent> {
  isEvent: (value: unknown) => value is TEvent
  redact: (event: TEvent) => TEvent
}

export interface JournalLoad {
  /** Oldest event timestamp (epoch ms) to load; null takes any age. */
  since: number | null
  limit: number
}

/** Where a journal keeps its events. A shared store is seen by every node and polled for what the others wrote. */
export interface JournalStore<TEvent extends JournalEvent> {
  readonly shared: boolean
  /** Newest first. */
  load(window: JournalLoad): Promise<TEvent[]>
  /** Never throws: a failed write is logged, and a shared store retries it later. */
  append(event: TEvent): Promise<void>
  /** Events stored since the last pull, possibly some already seen; newest first. */
  pull(limit: number): Promise<TEvent[]>
  /** The whole log as JSONL, oldest first; null while the store cannot be read. */
  exportJsonl(): Promise<string | null>
  dispose(): void
}

export const toJsonl = (events: readonly unknown[]): string => events.map(event => `${JSON.stringify(event)}\n`).join('')

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** The JSONL file under logs/ on this node: the store when no database is configured. */
export class FileJournalStore<TEvent extends JournalEvent> implements JournalStore<TEvent> {
  readonly shared = false

  constructor(
    private readonly file: string,
    private readonly codec: JournalCodec<TEvent>,
    private readonly channel: JournalLogChannel,
    private readonly label: string,
  ) {}

  async append(event: TEvent): Promise<void> {
    try {
      await appendFile(this.file, JSON.stringify(event) + '\n', 'utf8')
    } catch (error) {
      this.channel.error(`Failed to persist ${this.label} event`, { error: errorMessage(error) })
    }
  }

  async pull(): Promise<TEvent[]> {
    return []
  }

  async exportJsonl(): Promise<string> {
    try {
      return await readFile(this.file, 'utf-8')
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return ''
      throw error
    }
  }

  dispose(): void {}

  /** Lines that fail the codec are kept but not loaded; a log still holding redacted fields is rewritten. */
  async load({ since, limit }: JournalLoad): Promise<TEvent[]> {
    if (!existsSync(this.file)) return []

    const loaded: TEvent[] = []
    const kept: string[] = []
    let redacted = false

    try {
      const lines = createInterface({ input: createReadStream(this.file, { encoding: 'utf-8' }), crlfDelay: Infinity })
      for await (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!this.codec.isEvent(parsed)) {
            kept.push(trimmed)
            continue
          }
          const event = this.codec.redact(parsed)
          const serialized = JSON.stringify(event)
          if (serialized !== JSON.stringify(parsed)) redacted = true
          kept.push(serialized)
          const at = Date.parse(event.timestamp)
          if (!Number.isFinite(at) || (since !== null && at < since)) continue
          loaded.push(event)
        } catch {
          kept.push(trimmed)
        }
      }
    } catch (error) {
      this.channel.error(`Failed to load persisted ${this.label} events`, { error: errorMessage(error) })
      return []
    }

    if (redacted) await this.rewrite(kept)
    return loaded.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, limit)
  }

  private async rewrite(lines: readonly string[]): Promise<void> {
    const staged = `${this.file}.redacting`
    try {
      await writeFile(staged, lines.map(line => `${line}\n`).join(''), 'utf8')
      await rename(staged, this.file)
      this.channel.info(`Rewrote the ${this.label} event log without redacted fields`)
    } catch (error) {
      this.channel.error(`Failed to rewrite the ${this.label} event log`, { error: errorMessage(error) })
    }
  }
}
