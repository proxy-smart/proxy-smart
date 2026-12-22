// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { refusal } from '../src/lib/access-decision'
import { readPart10 } from '../src/lib/dicom-part10'
import { DICOM_TAGS } from '../src/lib/dicom-attributes'
import { inspectStowBody, type AdmitStudy } from '../src/lib/stow-inspection'
import { IMPLICIT_LITTLE_ENDIAN, STOW_CONTENT_TYPE, dicomInstance, stowBody } from './helpers/dicom-instance'

const OWN = '1.2.3.1'
const OTHER = '1.2.3.2'
const STUDY = DICOM_TAGS.StudyInstanceUID

function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size))
      controller.close()
    },
  })
}

function admitting(...studies: string[]): AdmitStudy & { asked: Array<string | null> } {
  const asked: Array<string | null> = []
  return Object.assign(async (studyUid: string | null) => {
    asked.push(studyUid)
    return studyUid && studies.includes(studyUid) ? null : refusal('not this study')
  }, { asked })
}

async function run(body: Uint8Array, admit: AdmitStudy, size = 7, contentType: string | null = STOW_CONTENT_TYPE) {
  const inspected = inspectStowBody(chunked(body, size), contentType, admit)
  const passed = await new Response(inspected.body).arrayBuffer().then((b) => new Uint8Array(b), () => null)
  return { passed, refusal: inspected.refusal() }
}

describe('reading a Part 10 instance', () => {
  const study = (bytes: Uint8Array, complete = true) => {
    const read = readPart10(bytes, [STUDY], complete)
    return read.kind === 'read' ? read.values.get(STUDY) : read.kind
  }

  it('reads the study of explicit and implicit little endian instances, past an undefined-length sequence', () => {
    expect(study(dicomInstance({ studyUid: OWN }))).toBe(OWN)
    expect(study(dicomInstance({ studyUid: OWN, transferSyntax: IMPLICIT_LITTLE_ENDIAN }))).toBe(OWN)
    expect(study(dicomInstance({ studyUid: OWN, sequence: true }))).toBe(OWN)
    expect(study(dicomInstance({ studyUid: OWN, sequence: true, transferSyntax: IMPLICIT_LITTLE_ENDIAN }))).toBe(OWN)
  })

  it('waits for more bytes, and calls a cut-off instance unreadable once it is whole', () => {
    const cut = dicomInstance({ studyUid: OWN }).subarray(0, 200)
    expect(study(cut, false)).toBe('incomplete')
    expect(study(cut, true)).toBe('unreadable')
  })

  it('calls unreadable what a PACS could read differently: deflated or big endian data, unknown VRs, tags out of order, no DICM', () => {
    expect(study(dicomInstance({ studyUid: OWN, transferSyntax: '1.2.840.10008.1.2.1.99' }))).toBe('unreadable')
    expect(study(dicomInstance({ studyUid: OWN, transferSyntax: '1.2.840.10008.1.2.2' }))).toBe('unreadable')
    const plain = dicomInstance({ studyUid: OWN })
    plain.set(new TextEncoder().encode('NOPE'), 128)
    expect(study(plain)).toBe('unreadable')
    const beyond = (extra: Array<[number, string, string]>) => readPart10(dicomInstance({ studyUid: OWN, extra }), [0x00300002], true).kind
    expect(beyond([[0x00300001, 'XX', 'ab']])).toBe('unreadable')
    expect(beyond([[0x00080020, 'DA', '20260101']])).toBe('unreadable')
    expect(beyond([[0x00300001, 'LO', 'ab']])).toBe('read')
  })
})

describe('inspecting a STOW-RS body', () => {
  it('passes the parts of admitted instances on byte for byte, without preamble or epilogue, asking once per study, whatever the chunking', async () => {
    const body = stowBody([dicomInstance({ studyUid: OWN }), dicomInstance({ studyUid: OWN, sopUid: `${OWN}.9` })])
    for (const size of [1, 7, 4096, body.length]) {
      const admit = admitting(OWN)
      const { passed, refusal: refused } = await run(body, admit, size)
      expect(refused).toBeNull()
      expect(passed).toEqual(body.subarray(2, body.length - 2))
      expect(admit.asked).toEqual([OWN])
    }
  })

  it('stops the upload at an instance of a study it may not store into, before that instance goes on', async () => {
    const other = dicomInstance({ studyUid: OTHER })
    const { passed, refusal: refused } = await run(stowBody([dicomInstance({ studyUid: OWN }), other]), admitting(OWN))
    expect(passed).toBeNull()
    expect(refused).toMatchObject({ allowed: false, status: 403 })
  })

  it('passes nothing after the close delimiter on', async () => {
    const trailing = stowBody([dicomInstance({ studyUid: OTHER })])
    const body = new Uint8Array([...stowBody([dicomInstance({ studyUid: OWN })]), ...trailing])
    const admit = admitting(OWN)
    const { passed, refusal: refused } = await run(body, admit, 64)
    expect(refused).toBeNull()
    expect(admit.asked).toEqual([OWN])
    expect(passed?.length).toBe(body.length - trailing.length - 4)
  })

  it('puts parts it cannot read to the decision as null', async () => {
    const text = (s: string) => new TextEncoder().encode(s)
    const cases: Array<[Uint8Array, string | null]> = [
      [text(`\r\n--x\r\nContent-Type: application/dicom+json\r\n\r\n[]\r\n--x--\r\n`), 'multipart/related; boundary=x'],
      [text(`\r\n--x\r\n\r\nnot dicom\r\n--x--\r\n`), 'multipart/related; boundary=x'],
      [dicomInstance({ studyUid: OWN }), 'application/dicom'],
      [stowBody([dicomInstance({ studyUid: OWN })]), 'multipart/related; boundary=a; boundary=stow-test-boundary'],
      [stowBody([dicomInstance({ studyUid: OWN, transferSyntax: '1.2.840.10008.1.2.1.99' })]), STOW_CONTENT_TYPE],
    ]
    for (const [body, contentType] of cases) {
      const admit = admitting(OWN)
      const { refusal: refused } = await run(body, admit, 64, contentType)
      expect(refused, contentType ?? '').not.toBeNull()
      expect(admit.asked).toContain(null)
    }
  })

  it('lets a lenient decision pass what it cannot read', async () => {
    const body = new TextEncoder().encode('not a multipart body')
    const { passed, refusal: refused } = await run(body, async () => null, 5, 'application/octet-stream')
    expect(refused).toBeNull()
    expect(passed).toEqual(body)
  })
})
