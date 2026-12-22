// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Refusal } from './access-decision'
import { DICOM_TAGS } from './dicom-attributes'
import { readPart10 } from './dicom-part10'

/** Decides one stored instance by its Study Instance UID; null when the instance could not be read. */
export type AdmitStudy = (studyUid: string | null) => Promise<Refusal | null>

export interface InspectedUpload {
  body: ReadableStream<Uint8Array> | null
  /** Why the upload was stopped, once it was. */
  refusal: () => Refusal | null
}

const MAX_HEADER_BYTES = 16 * 1024
/** How far into an instance its Study Instance UID must appear. */
const MAX_LEADING_BYTES = 8 * 1024 * 1024
const UID = /^[0-9]+(?:\.[0-9]+)*$/
const STUDY = DICOM_TAGS.StudyInstanceUID
const encoder = new TextEncoder()

/** `closed` passes the rest on as it is; `ended` drops what follows the close delimiter. */
type Phase = 'delimiter' | 'headers' | 'instance' | 'content' | 'closed' | 'ended'

export function multipartBoundary(contentType: string | null): string | null {
  if (!contentType || !/^\s*multipart\/related\s*;/i.test(contentType)) return null
  const found = [...contentType.matchAll(/;\s*boundary=(?:"([^"]+)"|([^;\s]+))/gi)]
  if (found.length !== 1) return null
  return found[0][1] ?? found[0][2] ?? null
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  const last = haystack.length - needle.length
  outer: for (let i = from; i <= last; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b
  const joined = new Uint8Array(a.length + b.length)
  joined.set(a)
  joined.set(b, a.length)
  return joined
}

/** A header line naming its field with RFC 9110 token characters. */
const HEADER_FIELD_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\s*:/

function isDicomPart(headers: string): boolean {
  const lines = headers.split('\r\n').filter(Boolean)
  const types = lines.filter((line) => /^content-type\s*:/i.test(line))
  return lines.every((line) => HEADER_FIELD_RE.test(line))
    && types.length === 1
    && /^content-type\s*:\s*application\/dicom\s*(?:;.*)?$/i.test(types[0])
}

/** Holds each part of a STOW-RS body back until its instance is admitted, and stops the upload at the first one that is not. */
class StowScanner {
  private pending: Uint8Array = new Uint8Array(0)
  private phase: Phase = 'delimiter'
  private first = true
  private contentAt = 0
  private readonly dashBoundary: Uint8Array
  private readonly delimiter: Uint8Array

  constructor(boundary: string, private readonly admit: AdmitStudy) {
    this.dashBoundary = encoder.encode(`--${boundary}`)
    this.delimiter = encoder.encode(`\r\n--${boundary}`)
  }

  /** The bytes that may go on, or the refusal that stops the upload. */
  async push(chunk: Uint8Array, final: boolean): Promise<Uint8Array[] | Refusal> {
    this.pending = concat(this.pending, chunk)
    const out: Uint8Array[] = []
    for (;;) {
      const step = await this.step(final, out)
      if (step === 'wait') return out
      if (step !== 'next') return step
    }
  }

  private emit(out: Uint8Array[], length: number): void {
    if (length > 0) out.push(this.pending.subarray(0, length))
    this.pending = this.pending.subarray(length)
  }

  private async unreadable(): Promise<Refusal | 'next'> {
    const refused = await this.admit(null)
    if (refused) return refused
    this.phase = 'closed'
    return 'next'
  }

  private async step(final: boolean, out: Uint8Array[]): Promise<'wait' | 'next' | Refusal> {
    if (this.phase === 'closed' || this.phase === 'ended') {
      if (this.phase === 'closed') this.emit(out, this.pending.length)
      this.pending = new Uint8Array(0)
      return 'wait'
    }
    if (this.phase === 'delimiter') return this.delimiterLine(final, out)
    if (this.phase === 'headers') return this.headers(final)
    if (this.phase === 'instance') return this.instance(final, out)
    const at = indexOf(this.pending, this.delimiter)
    if (at >= 0) {
      this.emit(out, at)
      this.phase = 'delimiter'
      return 'next'
    }
    this.emit(out, final ? this.pending.length : Math.max(0, this.pending.length - this.delimiter.length + 1))
    return 'wait'
  }

  private async delimiterLine(final: boolean, out: Uint8Array[]): Promise<'wait' | 'next' | Refusal> {
    const at = indexOf(this.pending, this.dashBoundary)
    const lineEnd = at < 0 ? -1 : indexOf(this.pending, encoder.encode('\r\n'), at + this.dashBoundary.length)
    const closes = at >= 0 && this.pending[at + this.dashBoundary.length] === 0x2d && this.pending[at + this.dashBoundary.length + 1] === 0x2d
    if (at < 0 || (!closes && lineEnd < 0)) {
      if (final || this.pending.length > MAX_HEADER_BYTES) return this.unreadable()
      return 'wait'
    }
    const opensLine = at === 0 ? this.first : at >= 2 && this.pending[at - 2] === 0x0d && this.pending[at - 1] === 0x0a
    if (!opensLine || (!this.first && at !== 2)) return this.unreadable()
    if (this.first) this.pending = this.pending.subarray(at)
    const delimiterEnd = this.first ? this.dashBoundary.length : at + this.dashBoundary.length
    if (closes) {
      this.emit(out, delimiterEnd + 2)
      this.phase = 'ended'
      return 'next'
    }
    const lineAt = this.first ? lineEnd - at : lineEnd
    const padding = new TextDecoder().decode(this.pending.subarray(delimiterEnd, lineAt))
    if (!/^[ \t]*$/.test(padding)) return this.unreadable()
    this.first = false
    this.emit(out, lineAt + 2)
    this.phase = 'headers'
    return 'next'
  }

  private async headers(final: boolean): Promise<'wait' | 'next' | Refusal> {
    const end = this.pending[0] === 0x0d && this.pending[1] === 0x0a ? 0 : indexOf(this.pending, encoder.encode('\r\n\r\n'))
    if (end < 0) return final || this.pending.length > MAX_HEADER_BYTES ? this.unreadable() : 'wait'
    if (!isDicomPart(new TextDecoder().decode(this.pending.subarray(0, end)))) return this.unreadable()
    this.contentAt = end === 0 ? 2 : end + 4
    this.phase = 'instance'
    return 'next'
  }

  private async instance(final: boolean, out: Uint8Array[]): Promise<'wait' | 'next' | Refusal> {
    const content = this.pending.subarray(this.contentAt)
    const end = indexOf(content, this.delimiter)
    const read = readPart10(end < 0 ? content : content.subarray(0, end), [STUDY], end >= 0 || final)
    if (read.kind === 'incomplete' && content.length <= MAX_LEADING_BYTES) return 'wait'
    const study = read.kind === 'read' ? read.values.get(STUDY) : undefined
    const refused = await this.admit(study && UID.test(study) ? study : null)
    if (refused) return refused
    this.emit(out, this.contentAt)
    this.phase = 'content'
    return 'next'
  }
}

/**
 * Passes a STOW-RS body on as `admit` decides each instance in it. A body that is not a multipart of
 * DICOM instances, and an instance whose study cannot be read, are put to `admit` as null.
 */
export function inspectStowBody(body: ReadableStream<Uint8Array> | null, contentType: string | null, admit: AdmitStudy): InspectedUpload {
  let refused: Refusal | null = null
  if (!body) return { body, refusal: () => refused }
  const decided = new Map<string | null, Promise<Refusal | null>>()
  const once: AdmitStudy = (studyUid) => {
    const known = decided.get(studyUid)
    if (known) return known
    const decision = admit(studyUid)
    decided.set(studyUid, decision)
    return decision
  }
  const boundary = multipartBoundary(contentType)
  const scanner = boundary ? new StowScanner(boundary, once) : null
  let passthrough = false

  const forward = async (chunk: Uint8Array, final: boolean, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!scanner && !passthrough) {
      refused = await once(null)
      passthrough = refused === null
    }
    if (refused) {
      controller.error(new Error(refused.message))
      return
    }
    if (!scanner) {
      if (chunk.length > 0) controller.enqueue(chunk)
      return
    }
    const result = await scanner.push(chunk, final)
    if (!Array.isArray(result)) {
      refused = result
      controller.error(new Error(result.message))
      return
    }
    for (const part of result) controller.enqueue(part)
  }

  return {
    body: body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => forward(chunk, false, controller),
      flush: (controller) => forward(new Uint8Array(0), true, controller),
    })),
    refusal: () => refused,
  }
}
