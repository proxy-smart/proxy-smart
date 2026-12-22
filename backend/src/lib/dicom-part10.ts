// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** Reads leading attributes of a DICOM Part 10 instance, stopping before pixel data. Strict: anything it cannot read the way a PACS would is unreadable. */

export type Part10Read =
  | { kind: 'read'; values: Map<number, string> }
  | { kind: 'incomplete' }
  | { kind: 'unreadable' }

const INCOMPLETE: Part10Read = { kind: 'incomplete' }
const UNREADABLE: Part10Read = { kind: 'unreadable' }
const MAGIC_OFFSET = 128
const DATASET_START = 132
const META_GROUP = 0x0002
const META_GROUP_LENGTH = 0x00020000
const DELIMITER_GROUP = 0xfffe
const TRANSFER_SYNTAX = 0x00020010
const ITEM = 0xfffee000
const ITEM_END = 0xfffee00d
const SEQUENCE_END = 0xfffee0dd
const UNDEFINED_LENGTH = 0xffffffff
const MAX_DEPTH = 16
const IMPLICIT_LITTLE_ENDIAN = '1.2.840.10008.1.2'
/** Big endian, deflated and JPIP-deflated datasets cannot be read in place. */
const UNREAD_SYNTAXES: ReadonlySet<string> = new Set(['1.2.840.10008.1.2.2', '1.2.840.10008.1.2.1.99', '1.2.840.10008.1.2.4.95'])
const LONG_VRS: ReadonlySet<string> = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV'])
const SHORT_VRS: ReadonlySet<string> = new Set([
  'AE', 'AS', 'AT', 'CS', 'DA', 'DS', 'DT', 'FD', 'FL', 'IS', 'LO', 'LT', 'PN', 'SH', 'SL', 'SS', 'ST', 'TM', 'UI', 'UL', 'US',
])
const TEXT_VRS: ReadonlySet<string> = new Set(['AE', 'CS', 'LO', 'SH', 'UI'])

interface Element {
  tag: number
  /** Empty where the encoding is implicit. */
  vr: string
  length: number
  valueAt: number
}

type Position = number | 'incomplete' | 'unreadable'

function readElement(view: DataView, pos: number, implicit: boolean): Element | 'incomplete' | 'unreadable' {
  if (pos + 8 > view.byteLength) return 'incomplete'
  const tag = ((view.getUint16(pos, true) << 16) | view.getUint16(pos + 2, true)) >>> 0
  if (implicit || tag >>> 16 === DELIMITER_GROUP) return { tag, vr: '', length: view.getUint32(pos + 4, true), valueAt: pos + 8 }
  const vr = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5))
  if (SHORT_VRS.has(vr)) return { tag, vr, length: view.getUint16(pos + 6, true), valueAt: pos + 8 }
  if (!LONG_VRS.has(vr)) return 'unreadable'
  if (pos + 12 > view.byteLength) return 'incomplete'
  return { tag, vr, length: view.getUint32(pos + 8, true), valueAt: pos + 12 }
}

function skipItems(view: DataView, start: number, implicit: boolean, depth: number): Position {
  if (depth > MAX_DEPTH) return 'unreadable'
  let pos = start
  for (;;) {
    const item = readElement(view, pos, true)
    if (typeof item === 'string') return item
    if (item.tag === SEQUENCE_END) return item.valueAt
    if (item.tag !== ITEM) return 'unreadable'
    const end = item.length === UNDEFINED_LENGTH ? skipElements(view, item.valueAt, implicit, depth + 1) : item.valueAt + item.length
    if (typeof end === 'string') return end
    pos = end
  }
}

function skipElements(view: DataView, start: number, implicit: boolean, depth: number): Position {
  let pos = start
  for (;;) {
    const element = readElement(view, pos, implicit)
    if (typeof element === 'string') return element
    if (element.tag === ITEM_END) return element.valueAt
    const end = element.length === UNDEFINED_LENGTH ? skipItems(view, element.valueAt, implicit, depth) : element.valueAt + element.length
    if (typeof end === 'string') return end
    pos = end
  }
}

function text(bytes: Uint8Array): string {
  return new TextDecoder('latin1').decode(bytes).replace(/[\0 ]+$/, '').trim()
}

/**
 * The values of `wanted` tags at the top level of a Part 10 instance, read up to the highest of them.
 * `complete` says whether `bytes` holds the whole instance; if not, running out of bytes is `incomplete`.
 */
export function readPart10(bytes: Uint8Array, wanted: readonly number[], complete: boolean): Part10Read {
  const shortOf = complete ? UNREADABLE : INCOMPLETE
  if (bytes.length < DATASET_START) return shortOf
  if (text(bytes.subarray(MAGIC_OFFSET, DATASET_START)) !== 'DICM') return UNREADABLE
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const last = Math.max(...wanted)
  const values = new Map<number, string>()
  let implicit: boolean | null = null
  let metaEnd = -1
  let previous = -1
  let pos = DATASET_START
  for (;;) {
    const pastMeta = metaEnd >= 0 && pos >= metaEnd
    if (pos === bytes.length && complete && implicit !== null && pastMeta) return { kind: 'read', values }
    if (pos + 4 > bytes.length) return shortOf
    const meta = view.getUint16(pos, true) === META_GROUP
    if (meta === pastMeta || (!meta && implicit === null)) return UNREADABLE
    if (!meta && previous >>> 16 === META_GROUP && pos !== metaEnd) return UNREADABLE
    const element = readElement(view, pos, !meta && implicit === true)
    if (element === 'incomplete') return shortOf
    if (element === 'unreadable' || element.tag <= previous || element.tag >>> 16 === DELIMITER_GROUP) return UNREADABLE
    if ((element.tag === META_GROUP_LENGTH) !== (previous === -1)) return UNREADABLE
    previous = element.tag
    if (!meta && element.tag > last) return { kind: 'read', values }
    if (element.tag === META_GROUP_LENGTH) {
      if (element.length !== 4 || element.valueAt + 4 > bytes.length) return element.length === 4 ? shortOf : UNREADABLE
      metaEnd = element.valueAt + 4 + view.getUint32(element.valueAt, true)
      pos = element.valueAt + 4
      continue
    }
    if (wanted.includes(element.tag) && element.vr !== '' && !TEXT_VRS.has(element.vr)) return UNREADABLE
    if (element.length === UNDEFINED_LENGTH) {
      if (wanted.includes(element.tag)) return UNREADABLE
      const end = skipItems(view, element.valueAt, implicit === true, 1)
      if (end === 'incomplete') return shortOf
      if (end === 'unreadable') return UNREADABLE
      pos = end
      continue
    }
    const end = element.valueAt + element.length
    if (element.tag === TRANSFER_SYNTAX || wanted.includes(element.tag)) {
      if (end > bytes.length) return shortOf
      const value = text(bytes.subarray(element.valueAt, end))
      if (element.tag === TRANSFER_SYNTAX) {
        if (UNREAD_SYNTAXES.has(value)) return UNREADABLE
        implicit = value === IMPLICIT_LITTLE_ENDIAN
      } else values.set(element.tag, value)
    }
    pos = end
  }
}
