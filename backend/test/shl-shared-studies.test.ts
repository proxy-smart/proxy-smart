// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach } from 'bun:test'
import { clearSharedStudiesCache, patientStudyUids, sharedStudyUids } from '../src/lib/shl/shared-studies'
import type { ServiceLookupDeps } from '../src/lib/imaging/study-filing'

const SERVER = 'http://fhir.test/fhir'
const PATIENT = 'p1'

function study(id: string, uid: string, patient: string) {
  return {
    resource: {
      resourceType: 'ImagingStudy',
      id,
      status: 'available',
      subject: { reference: `Patient/${patient}` },
      identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${uid}` }],
    },
  }
}

function deps(entries: unknown[], status = 200): ServiceLookupDeps & { urls: string[] } {
  const urls: string[] = []
  return {
    urls,
    token: async () => 'service-token',
    fetch: async (url) => {
      urls.push(url)
      return Response.json({ resourceType: 'Bundle', type: 'searchset', entry: entries }, { status })
    },
  }
}

const BUNDLE = [study('a', '1.1', PATIENT), study('b', '1.2', PATIENT), study('c', '9.9', 'p2')]

describe('studies a share link holds', () => {
  beforeEach(clearSharedStudiesCache)

  it('lists the shared patient\'s studies and none of another patient\'s', async () => {
    const d = deps(BUNDLE)
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER }, d)).toEqual(['1.1', '1.2'])
    expect(new URL(d.urls[0]).searchParams.get('patient')).toBe(`Patient/${PATIENT}`)
  })

  it('reads every page of an upstream that takes at most 100 a page, as Amazon HealthLake does', async () => {
    const urls: string[] = []
    const paged: ServiceLookupDeps = {
      token: async () => 'service-token',
      fetch: async (url) => {
        urls.push(url)
        const parsed = new URL(url)
        if (Number(parsed.searchParams.get('_count') ?? 0) > 100) return new Response('_count too large', { status: 400 })
        return parsed.searchParams.get('page') === '2'
          ? Response.json({ resourceType: 'Bundle', type: 'searchset', entry: [study('c', '1.3', PATIENT)] })
          : Response.json({ resourceType: 'Bundle', type: 'searchset', link: [{ relation: 'next', url: `${SERVER}/ImagingStudy?page=2` }], entry: BUNDLE.slice(0, 2) })
      },
    }
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER }, paged)).toEqual(['1.1', '1.2', '1.3'])
    expect(urls).toHaveLength(2)
  })

  it('narrows a study-scoped share to its study, and to nothing when the study is not the patient\'s', async () => {
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER, studyInstanceUID: '1.2' }, deps(BUNDLE))).toEqual(['1.2'])
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER, studyInstanceUID: '9.9' }, deps(BUNDLE))).toEqual([])
  })

  it('leaves out studies the patient chose not to share', async () => {
    const selective = { excludedTypes: [], excludedIds: ['ImagingStudy/a'], excludedObservationCategories: [] }
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER, selective }, deps(BUNDLE))).toEqual(['1.2'])
  })

  it('answers null when the studies cannot be listed', async () => {
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER }, deps([], 500))).toBeNull()
    const noToken = { ...deps(BUNDLE), token: async () => { throw new Error('no token') } }
    expect(await patientStudyUids({ patientId: PATIENT, fhirServerUrl: SERVER }, noToken)).toBeNull()
  })

  it('asks FHIR once per link while the answer is fresh, and again after a failed lookup', async () => {
    const failing = deps([], 503)
    expect(await sharedStudyUids('shl-1', { patientId: PATIENT, fhirServerUrl: SERVER }, failing)).toBeNull()
    const d = deps(BUNDLE)
    await sharedStudyUids('shl-1', { patientId: PATIENT, fhirServerUrl: SERVER }, d)
    await sharedStudyUids('shl-1', { patientId: PATIENT, fhirServerUrl: SERVER }, d)
    expect(d.urls).toHaveLength(1)
  })
})
