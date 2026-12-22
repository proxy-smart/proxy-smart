// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export const EXPLICIT_LITTLE_ENDIAN = '1.2.840.10008.1.2.1'
export const IMPLICIT_LITTLE_ENDIAN = '1.2.840.10008.1.2'
const SECONDARY_CAPTURE = '1.2.840.10008.5.1.4.1.1.7'

export interface InstanceFields {
  studyUid: string
  seriesUid?: string
  sopUid?: string
  patientId?: string
  transferSyntax?: string
  /** Elements written as given, after the generated ones, e.g. to put a tag out of order. */
  extra?: Array<[tag: number, vr: string, value: string | Uint8Array]>
  /** An undefined-length sequence (0008,1140) before the study, holding one item with a UID. */
  sequence?: boolean
}

function bytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function value(vr: string, raw: string | Uint8Array): Uint8Array {
  const data = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw
  if (data.length % 2 === 0) return data
  return bytes(data, new Uint8Array([vr === 'UI' || vr === 'OB' ? 0 : 0x20]))
}

function u16(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff])
}

function u32(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff])
}

function tagBytes(tag: number): Uint8Array {
  return bytes(u16(tag >>> 16), u16(tag & 0xffff))
}

function element(tag: number, vr: string, raw: string | Uint8Array, implicit: boolean): Uint8Array {
  const data = value(vr, raw)
  if (implicit) return bytes(tagBytes(tag), u32(data.length), data)
  const vrBytes = new TextEncoder().encode(vr)
  if (['OB', 'OW', 'SQ', 'UN', 'UT'].includes(vr)) return bytes(tagBytes(tag), vrBytes, u16(0), u32(data.length), data)
  return bytes(tagBytes(tag), vrBytes, u16(data.length), data)
}

function undefinedSequence(implicit: boolean): Uint8Array {
  const item = element(0x00081155, 'UI', '1.2.3.999', implicit)
  const header = implicit ? bytes(tagBytes(0x00081140), u32(0xffffffff)) : bytes(tagBytes(0x00081140), new TextEncoder().encode('SQ'), u16(0), u32(0xffffffff))
  return bytes(header, tagBytes(0xfffee000), u32(0xffffffff), item, tagBytes(0xfffee00d), u32(0), tagBytes(0xfffee0dd), u32(0))
}

/** A minimal Part 10 Secondary Capture instance without pixel data. */
export function dicomInstance(fields: InstanceFields): Uint8Array<ArrayBuffer> {
  const sopUid = fields.sopUid ?? `${fields.studyUid}.1.1`
  const syntax = fields.transferSyntax ?? EXPLICIT_LITTLE_ENDIAN
  const implicit = syntax === IMPLICIT_LITTLE_ENDIAN
  const metaBody = bytes(
    element(0x00020001, 'OB', new Uint8Array([0, 1]), false),
    element(0x00020002, 'UI', SECONDARY_CAPTURE, false),
    element(0x00020003, 'UI', sopUid, false),
    element(0x00020010, 'UI', syntax, false),
  )
  const meta = bytes(element(0x00020000, 'UL', u32(metaBody.length), false), metaBody)
  const dataset = bytes(
    element(0x00080016, 'UI', SECONDARY_CAPTURE, implicit),
    element(0x00080018, 'UI', sopUid, implicit),
    element(0x00080060, 'CS', 'OT', implicit),
    ...(fields.sequence ? [undefinedSequence(implicit)] : []),
    element(0x00100020, 'LO', fields.patientId ?? 'adversarial', implicit),
    element(0x0020000d, 'UI', fields.studyUid, implicit),
    element(0x0020000e, 'UI', fields.seriesUid ?? `${fields.studyUid}.1`, implicit),
    element(0x00200013, 'IS', '1', implicit),
    ...(fields.extra ?? []).map(([tag, vr, raw]) => element(tag, vr, raw, implicit)),
  )
  return bytes(new Uint8Array(128), new TextEncoder().encode('DICM'), meta, dataset)
}

export const STOW_BOUNDARY = 'stow-test-boundary'
export const STOW_CONTENT_TYPE = `multipart/related; type="application/dicom"; boundary=${STOW_BOUNDARY}`

/** A STOW-RS body carrying each instance as one application/dicom part. */
export function stowBody(instances: Uint8Array[], boundary = STOW_BOUNDARY): Uint8Array<ArrayBuffer> {
  const text = (s: string) => new TextEncoder().encode(s)
  return bytes(
    ...instances.flatMap((instance) => [text(`\r\n--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`), instance]),
    text(`\r\n--${boundary}--\r\n`),
  )
}
