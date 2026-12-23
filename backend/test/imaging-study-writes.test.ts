// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { imagingStudyWriteRefusal, writtenStudyUids, type ImagingStudyWriteDeps } from '../src/lib/imaging/imaging-study-writes'
import type { DicomAccessMode } from '../src/lib/dicomweb-access'
import type { FhirRequestInput } from '../src/lib/fhir-request-pipeline'

const OWN = '1.2.3.1'
const OTHERS = '1.2.3.2'
const NEW = '1.2.3.9'
const caller = { tokenPayload: { sub: 'a', scope: 'patient/ImagingStudy.crus' }, authHeader: 'Bearer a' }

function deps(over: { mode?: DicomAccessMode; search?: number; filed?: boolean | null } = {}): ImagingStudyWriteDeps & { searches: string[] } {
  const searches: string[] = []
  return {
    searches,
    mode: () => over.mode ?? 'enforce',
    searchImagingStudies: async (_caller, query) => {
      searches.push(query)
      return { status: over.search ?? 200, studyUids: query.includes(OWN) ? [OWN] : [] }
    },
    studyFiled: async (uid) => (over.filed === undefined ? uid === OTHERS : over.filed),
  }
}

function study(...uids: string[]): Record<string, unknown> {
  return {
    resourceType: 'ImagingStudy', status: 'available', subject: { reference: 'Patient/a' },
    identifier: uids.map((uid) => ({ system: 'urn:dicom:uid', value: `urn:oid:${uid}` })),
  }
}

function write(method: string, resourcePath: string, body: unknown): Pick<FhirRequestInput, 'method' | 'resourcePath' | 'body'> {
  return { method, resourcePath, body: typeof body === 'string' ? body : JSON.stringify(body) }
}

describe('ImagingStudy writes through the FHIR proxy', () => {
  it('file a study the caller can find, or one no ImagingStudy names yet', async () => {
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(OWN)), deps())).toBeNull()
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(NEW)), deps())).toBeNull()
    expect(await imagingStudyWriteRefusal(caller, write('PUT', 'ImagingStudy/s1', study(OWN, NEW)), deps())).toBeNull()
  })

  it('refuse a create, update or conditional write naming a study another ImagingStudy names', async () => {
    for (const req of [
      write('POST', 'ImagingStudy', study(OTHERS)),
      write('PUT', 'ImagingStudy/s1', study(OWN, OTHERS)),
      write('PUT', 'ImagingStudy', study(OTHERS)),
      write('POST', 'Patient/a/ImagingStudy', study(OTHERS)),
    ]) {
      expect(await imagingStudyWriteRefusal(caller, req, deps())).toMatchObject({ allowed: false, status: 403 })
    }
  })

  it('count an identifier of any system whose value is a urn:oid as a study it names', async () => {
    const resource = { ...study(), identifier: [{ system: 'urn:other', value: `urn:oid:${OTHERS}` }] }
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', resource), deps())).toMatchObject({ status: 403 })
  })

  it('fail closed with 502 when filing cannot be checked, and refuse on a FHIR refusal of the search', async () => {
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(NEW)), deps({ filed: null }))).toMatchObject({ status: 502 })
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(OWN)), deps({ search: 500 }))).toMatchObject({ status: 502 })
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(OTHERS)), deps({ search: 403 }))).toMatchObject({ status: 403 })
  })

  it('refuse a patch that reaches identifier, and one that cannot be read', async () => {
    const add = [{ op: 'add', path: '/identifier/-', value: { system: 'urn:dicom:uid', value: `urn:oid:${OTHERS}` } }]
    expect(await imagingStudyWriteRefusal(caller, write('PATCH', 'ImagingStudy/s1', add), deps())).toMatchObject({ status: 403 })
    const fhirPath = { resourceType: 'Parameters', parameter: [{ name: 'operation', part: [
      { name: 'type', valueCode: 'add' }, { name: 'path', valueString: 'ImagingStudy' }, { name: 'name', valueString: 'identifier' },
    ] }] }
    expect(await imagingStudyWriteRefusal(caller, write('PATCH', 'ImagingStudy', fhirPath), deps())).toMatchObject({ status: 403 })
    expect(await imagingStudyWriteRefusal(caller, write('PATCH', 'ImagingStudy/s1', '<Parameters/>'), deps())).toMatchObject({ status: 403 })
    const note = [{ op: 'replace', path: '/description', value: 'Knee' }]
    expect(await imagingStudyWriteRefusal(caller, write('PATCH', 'ImagingStudy/s1', note), deps())).toBeNull()
  })

  it('refuse an ImagingStudy write whose body is not a JSON ImagingStudy', async () => {
    expect(await imagingStudyWriteRefusal(caller, write('PUT', 'ImagingStudy/s1', '<ImagingStudy/>'), deps())).toMatchObject({ status: 403 })
  })

  it('leave searches, operations and other resources alone', () => {
    expect(writtenStudyUids(write('POST', 'ImagingStudy/_search', 'identifier=x'))).toBeNull()
    expect(writtenStudyUids(write('POST', 'ImagingStudy/s1/$meta-add', { resourceType: 'Parameters' }))).toBeNull()
    expect(writtenStudyUids(write('POST', 'Observation', { resourceType: 'Observation' }))).toBeNull()
    expect(writtenStudyUids({ method: 'GET', resourcePath: 'ImagingStudy' })).toBeNull()
  })

  it('only log in audit-only mode, and skip the lookups when disabled', async () => {
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(OTHERS)), deps({ mode: 'audit-only' }))).toBeNull()
    const disabled = deps({ mode: 'disabled' })
    expect(await imagingStudyWriteRefusal(caller, write('POST', 'ImagingStudy', study(OTHERS)), disabled)).toBeNull()
    expect(disabled.searches).toEqual([])
  })
})
