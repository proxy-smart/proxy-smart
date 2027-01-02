// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { addedByProvenance, ADDED_BY_POLICY, fhirUserAgent } from '../src/lib/fhir-authorship'
import { eraseRecord, type ErasureRequest } from '../src/lib/fhir-erasure'

const BASE = 'http://fhir.test/fhir'
const PATIENT = { fhirUser: 'Patient/p1', patient: 'p1', scope: 'patient/Condition.cruds' }

type Res = Record<string, unknown>

interface FakeServer {
  history: Res[]
  provenance: Res[]
  referrers: Res[]
  calls: string[]
  fail?: string
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/fhir+json' } })
}

function bundle(entries: Res[]): Res {
  return { resourceType: 'Bundle', entry: entries }
}

function fakeServer(server: FakeServer): ErasureRequest['upstreamFetch'] {
  return async (url, init) => {
    const method = init?.method ?? 'GET'
    const path = url.slice(BASE.length + 1)
    server.calls.push(`${method} ${path}`)
    if (server.fail && path.startsWith(server.fail)) return new Response('boom', { status: 500 })
    if (path.startsWith('Condition/c1/_history')) return json(bundle(server.history.map((resource) => ({ resource }))))
    if (path.startsWith('Provenance?target=')) return json(bundle(server.provenance.map((resource) => ({ resource }))))
    if (path.startsWith('Condition?_id=')) {
      return json(bundle(server.referrers.map((resource) => ({ resource, search: { mode: 'include' } }))))
    }
    return json({ resourceType: 'OperationOutcome' })
  }
}

function condition(extra: Res = {}): Res {
  return { resourceType: 'Condition', id: 'c1', meta: { versionId: '1' }, subject: { reference: 'Patient/p1' }, ...extra }
}

const CONFIRMED = { verificationStatus: { coding: [{ code: 'confirmed' }] } }
const UNCONFIRMED = { verificationStatus: { coding: [{ code: 'provisional' }] } }

async function addedBy(actor: string, version = '1', actedAs?: string): Promise<Res> {
  const who = actedAs ? { reference: actedAs } : fhirUserAgent(actor)
  const provenance = await addedByProvenance({ type: 'Condition', id: 'c1', version, chart: 'Patient/p1' }, actor, who)
  return { ...provenance, id: `added-${actor.replace('/', '-')}` }
}

function request(server: FakeServer, overrides: Partial<ErasureRequest> = {}): ErasureRequest {
  return {
    resourceType: 'Condition',
    resourceId: 'c1',
    tokenPayload: PATIENT,
    serverUrl: BASE,
    authHeader: 'Bearer t',
    upstreamFetch: fakeServer(server),
    expungeSupported: true,
    personPatient: async (person) => (person === 'Person/m1' ? 'Patient/p1' : undefined),
    unsignedOwnRecords: true,
    ...overrides,
  }
}

async function server(partial: Partial<FakeServer> = {}): Promise<FakeServer> {
  return { history: [condition()], provenance: [await addedBy('Patient/p1')], referrers: [], calls: [], ...partial }
}

describe('eraseRecord', () => {
  it('deletes the record and the Provenance recording who added it, and expunges both', async () => {
    const s = await server()
    const result = await eraseRecord(request(s))
    expect(result.status).toBe(200)
    expect(s.calls).toContain('DELETE Provenance/added-Patient-p1')
    expect(s.calls).toContain('POST Provenance/added-Patient-p1/$expunge')
    expect(s.calls).toContain('DELETE Condition/c1')
    expect(s.calls[s.calls.length - 1]).toBe('POST Condition/c1/$expunge')
  })

  it('keeps a shared Provenance and only drops this target', async () => {
    const s = await server()
    s.provenance.push({
      resourceType: 'Provenance', id: 'pr2',
      target: [{ reference: 'Condition/c1/_history/2' }, { reference: 'Observation/o9' }, { reference: 'Patient/p1' }],
      agent: [{ who: { reference: 'Device/scribe' } }],
    })
    let putBody: unknown
    const base = fakeServer(s)
    const result = await eraseRecord(request(s, {
      upstreamFetch: async (url, init) => {
        if (init?.method === 'PUT') putBody = JSON.parse(String(init.body))
        return base(url, init)
      },
    }))
    expect(result.status).toBe(200)
    expect(s.calls).toContain('PUT Provenance/pr2')
    expect(s.calls).not.toContain('DELETE Provenance/pr2')
    expect(putBody).toMatchObject({ target: [{ reference: 'Observation/o9' }, { reference: 'Patient/p1' }] })
  })

  it('drops a Provenance left pointing at nothing but the chart', async () => {
    const s = await server()
    s.provenance.push({
      resourceType: 'Provenance', id: 'pr3',
      target: [{ reference: 'Condition/c1' }, { reference: 'Patient/p1' }],
      agent: [{ who: { reference: 'Patient/p1' } }],
    })
    expect((await eraseRecord(request(s))).status).toBe(200)
    expect(s.calls).toContain('DELETE Provenance/pr3')
  })

  it.each([
    ['a confirmed version in its history', { history: [condition({ meta: { versionId: '2' }, verificationStatus: { coding: [{ code: 'confirmed' }] } }), condition()] }],
    ['a clinician as asserter', { history: [condition({ asserter: { reference: 'Practitioner/dr1' } })] }],
    ['a performing organization', { history: [condition({ performer: [{ actor: { reference: 'Organization/lab' } }] })] }],
  ])('refuses a record with %s', async (_label, partial) => {
    const s = await server(partial)
    const result = await eraseRecord(request(s))
    expect(result.status).toBe(409)
    expect(s.calls.some((c) => c.startsWith('DELETE') || c.startsWith('PUT'))).toBe(false)
  })

  it('refuses a record a clinician Provenance attests', async () => {
    const s = await server()
    s.provenance.push({ resourceType: 'Provenance', id: 'p', target: [{ reference: 'Condition/c1' }], agent: [{ who: { reference: 'PractitionerRole/r1' } }] })
    expect((await eraseRecord(request(s))).status).toBe(409)
  })

  it.each([
    ['another patient', 'Patient/p2', undefined],
    ['a relative', 'RelatedPerson/r1', undefined],
    ['a caregiver signed in as their Person', 'Person/carer', 'Patient/p2'],
  ])('lets a patient erase from their own chart what %s added', async (_label, adder, actedAs) => {
    const s = await server({ provenance: [await addedBy(adder, '1', actedAs)] })
    expect((await eraseRecord(request(s))).status).toBe(200)
    expect(s.calls).toContain('DELETE Condition/c1')
  })

  it.each([
    ['a clinician', 'Practitioner/dr1', undefined],
    ['a clinician signed in as their Person', 'Person/doc', 'Practitioner/dr1'],
    ['a Person the proxy could not place', 'Person/doc', undefined],
  ])('refuses a patient a record of their own chart that %s added', async (_label, adder, actedAs) => {
    const s = await server({ provenance: [await addedBy(adder, '1', actedAs)] })
    expect((await eraseRecord(request(s))).status).toBe(403)
    expect(s.calls.some((c) => c.startsWith('DELETE'))).toBe(false)
  })

  it('does not take a Person for a caregiver because the Provenance was relabelled', async () => {
    const relabelled = { ...(await addedBy('Person/doc', '1', 'Practitioner/dr1')), agent: [{ who: { reference: 'Patient/p1' } }] }
    expect((await eraseRecord(request(await server({ provenance: [relabelled] })))).status).toBe(403)
  })

  it('refuses a caregiver what the patient added, and a record that was on another chart in any version', async () => {
    const carer = { tokenPayload: { fhirUser: 'Person/carer', patient: 'p1', scope: 'patient/Condition.cruds' } }
    expect((await eraseRecord(request(await server(), carer))).status).toBe(403)
    const moved = await server({
      history: [condition({ meta: { versionId: '2' } }), condition({ subject: { reference: 'Patient/p9' } })],
      provenance: [await addedBy('Patient/p2')],
    })
    expect((await eraseRecord(request(moved))).status).toBe(403)
  })

  it('lets a member erase an import that arrived confirmed, until the mark is taken off and set again here', async () => {
    const imported = condition(CONFIRMED)
    const reviewed = [condition({ ...CONFIRMED, meta: { versionId: '3' } }), condition({ ...UNCONFIRMED, meta: { versionId: '2' } }), imported]
    expect((await eraseRecord(request(await server({ history: [imported] })))).status).toBe(200)
    expect((await eraseRecord(request(await server({ history: [condition({ ...CONFIRMED, meta: { versionId: '2' } }), imported] })))).status).toBe(200)
    expect((await eraseRecord(request(await server({ history: reviewed })))).status).toBe(409)
  })

  it('answers 502 when it cannot read who stands behind a record', async () => {
    for (const fail of ['Condition/c1/_history', 'Provenance?target=']) {
      const s = await server({ fail })
      expect((await eraseRecord(request(s))).status).toBe(502)
      expect(s.calls.some((c) => c.startsWith('DELETE'))).toBe(false)
    }
  })

  it('refuses a record nobody is recorded as having added on another patient\'s chart', async () => {
    const s = await server({ provenance: [], history: [condition({ subject: { reference: 'Patient/p2' } })] })
    expect((await eraseRecord(request(s)))).toMatchObject({ status: 403 })
  })

  it('ignores a Provenance a client wrote claiming to have added the record', async () => {
    const relabelled = { ...(await addedBy('Practitioner/dr1')), agent: [{ who: { reference: 'Patient/p1' } }] }
    const unsigned = {
      resourceType: 'Provenance', id: 'claim', policy: [ADDED_BY_POLICY],
      target: [{ reference: 'Condition/c1/_history/1' }], agent: [{ who: { reference: 'Patient/p1' } }],
    }
    expect((await eraseRecord(request(await server({ provenance: [relabelled, unsigned] }))))).toMatchObject({ status: 403 })
  })

  it('only counts the signature for the version the record was created as', async () => {
    const s = await server({ history: [condition({ meta: { versionId: '2' } }), condition()], provenance: [await addedBy('Patient/p1', '2')] })
    expect((await eraseRecord(request(s))).status).toBe(403)
  })

  it('lets whoever added a record erase it, including a caregiver signed in as their Person', async () => {
    const s = await server({ provenance: [await addedBy('Person/carer')] })
    const result = await eraseRecord(request(s, { tokenPayload: { fhirUser: 'Person/carer', patient: 'p1', scope: 'patient/Condition.cruds' } }))
    expect(result.status).toBe(200)
    expect(s.calls).toContain('DELETE Condition/c1')
  })

  it('matches a record added as the Patient when the member now signs in as their Person', async () => {
    const result = await eraseRecord(request(await server(), { tokenPayload: { fhirUser: 'Person/m1', scope: 'patient/Condition.cruds' } }))
    expect(result.status).toBe(200)
  })

  describe('a record from before the proxy recorded who added records', () => {
    const selfReported = (extra: Res = {}) => server({ provenance: [], history: [condition({ asserter: { reference: 'Patient/p1' }, ...extra })] })

    it('stays out of reach unless the deployment allows erasing unsigned records', async () => {
      const s = await selfReported()
      expect((await eraseRecord(request(s, { unsignedOwnRecords: false }))).status).toBe(403)
      expect(s.calls.some((c) => c.startsWith('DELETE'))).toBe(false)
    })

    it('is the member\'s when its first version names only them, on their own chart', async () => {
      const s = await selfReported()
      expect((await eraseRecord(request(s))).status).toBe(200)
      expect(s.calls).toContain('DELETE Condition/c1')
    })

    it('matches through the Person the member signs in as, and absolute references', async () => {
      const s = await selfReported({ recorder: { reference: 'https://fhir.example/fhir/Person/m1' } })
      expect((await eraseRecord(request(s, { tokenPayload: { fhirUser: 'Person/m1', scope: 'patient/Condition.cruds' } }))).status).toBe(200)
    })

    it.each([
      ['someone else among its authors', { recorder: { reference: 'RelatedPerson/r1' } }],
      ['another patient\'s chart', { subject: { reference: 'Patient/p2' } }],
    ])('is refused with %s', async (_label, extra) => {
      const s = await selfReported(extra)
      expect((await eraseRecord(request(s))).status).toBe(403)
      expect(s.calls.some((c) => c.startsWith('DELETE'))).toBe(false)
    })

    it('only reads authorship from the version it was created as', async () => {
      const s = await server({ provenance: [], history: [condition({ meta: { versionId: '2' }, asserter: { reference: 'Patient/p1' } }), condition({ recorder: { reference: 'RelatedPerson/r1' } })] })
      expect((await eraseRecord(request(s))).status).toBe(403)
    })

    it('belongs to the member when it names no author at all, as an imported claim does', async () => {
      const s = await server({ provenance: [], history: [condition()] })
      expect((await eraseRecord(request(s, { tokenPayload: { fhirUser: 'Person/m1', scope: 'patient/Condition.cruds' } }))).status).toBe(200)
      expect(s.calls).toContain('DELETE Condition/c1')
    })

    it('keeps an author-less record a clinician confirmed', async () => {
      const s = await server({ provenance: [], history: [condition({ verificationStatus: { coding: [{ code: 'confirmed' }] } })] })
      expect((await eraseRecord(request(s))).status).toBe(409)
    })

    it('does not apply once an added-by Provenance points at the record', async () => {
      const s = await selfReported()
      s.provenance.push(await addedBy('Practitioner/dr1'))
      expect((await eraseRecord(request(s))).status).toBe(403)
    })

    it('still refuses what a clinician attested', async () => {
      const s = await selfReported({ recorder: { reference: 'Practitioner/dr1' } })
      expect((await eraseRecord(request(s))).status).not.toBe(200)
    })
  })

  it('refuses clinicians and apps without a member behind them', async () => {
    const s = await server({ provenance: [await addedBy('Practitioner/dr1')] })
    expect((await eraseRecord(request(s, { tokenPayload: { fhirUser: 'Practitioner/dr1', patient: 'p1' } }))).status).toBe(403)
    expect((await eraseRecord(request(s, { tokenPayload: { scope: 'system/*.cruds' } }))).status).toBe(403)
  })

  it.each(['Patient', 'Person', 'Consent', 'Provenance', 'AuditEvent'])('keeps a %s', async (resourceType) => {
    const s = await server()
    expect((await eraseRecord(request(s, { resourceType }))).status).toBe(422)
    expect(s.calls).toHaveLength(0)
  })

  it('refuses while another record still references it', async () => {
    const s = await server({ referrers: [{ resourceType: 'Encounter', id: 'e1' }] })
    const result = await eraseRecord(request(s))
    expect(result.status).toBe(409)
    expect(JSON.stringify(result.body)).toContain('Encounter/e1')
  })

  it('refuses up front when the server cannot purge history', async () => {
    const s = await server()
    expect((await eraseRecord(request(s, { expungeSupported: false }))).status).toBe(501)
    expect(s.calls).toHaveLength(0)
  })

  it('reports an upstream failure instead of claiming success', async () => {
    const result = await eraseRecord(request(await server({ fail: 'Condition/c1/$expunge' })))
    expect(result.status).toBe(502)
  })

  it('answers 404 for a record that does not exist', async () => {
    expect((await eraseRecord(request(await server({ history: [] })))).status).toBe(404)
  })
})

describe('eraseRecord for an ImagingStudy', () => {
  const STUDY_UID = '1.2.840.1'

  function study(id = 'is1'): Res {
    return {
      resourceType: 'ImagingStudy', id, meta: { versionId: '1' }, status: 'available', subject: { reference: 'Patient/p1' },
      identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${STUDY_UID}` }],
    }
  }

  async function imagingServer(named: Res[] = [study()]) {
    const provenance = { ...(await addedByProvenance({ type: 'ImagingStudy', id: 'is1', version: '1', chart: 'Patient/p1' }, 'Patient/p1')), id: 'added' }
    const calls: string[] = []
    const upstreamFetch: ErasureRequest['upstreamFetch'] = async (url, init) => {
      const method = init?.method ?? 'GET'
      const path = url.slice(BASE.length + 1)
      calls.push(`${method} ${path}`)
      if (path.startsWith('ImagingStudy/is1/_history')) return json(bundle([{ resource: study() }]))
      if (path.startsWith('Provenance?target=')) return json(bundle([{ resource: provenance }]))
      if (path.startsWith('ImagingStudy?_id=')) return json(bundle([]))
      if (path.startsWith('ImagingStudy?identifier=')) return json(bundle(named.map((resource) => ({ resource }))))
      return json({ resourceType: 'OperationOutcome' })
    }
    return { calls, upstreamFetch }
  }

  function imagingRequest(upstreamFetch: ErasureRequest['upstreamFetch'], eraseStudyImages?: ErasureRequest['eraseStudyImages']): ErasureRequest {
    return {
      resourceType: 'ImagingStudy', resourceId: 'is1', tokenPayload: PATIENT, serverUrl: BASE, authHeader: 'Bearer t',
      upstreamFetch, expungeSupported: true, personPatient: async () => undefined, eraseStudyImages, unsignedOwnRecords: false,
    }
  }

  it('deletes the images before the record, so a failed delete leaves the record to retry', async () => {
    const { calls, upstreamFetch } = await imagingServer()
    const result = await eraseRecord(imagingRequest(upstreamFetch, async (uid) => {
      calls.push(`PACS DELETE ${uid}`)
      return 'erased'
    }))
    expect(result.status).toBe(200)
    expect(calls.indexOf(`PACS DELETE ${STUDY_UID}`)).toBeLessThan(calls.indexOf('DELETE ImagingStudy/is1'))
    expect(calls.find((c) => c.startsWith('GET ImagingStudy?identifier='))).toContain(encodeURIComponent(`urn:dicom:uid|urn:oid:${STUDY_UID}`))
  })

  it('keeps the images while another record names the same study', async () => {
    const { calls, upstreamFetch } = await imagingServer([study(), study('is2')])
    let pacsCalls = 0
    const result = await eraseRecord(imagingRequest(upstreamFetch, async () => {
      pacsCalls++
      return 'erased'
    }))
    expect(result.status).toBe(200)
    expect(pacsCalls).toBe(0)
    expect(calls).toContain('DELETE ImagingStudy/is1')
    expect(JSON.stringify(result.body)).toContain('its images stay')
  })

  it.each([
    ['the PACS delete fails', async () => { throw new Error('HTTP 500') }, 502],
    ['the PACS cannot delete', async () => 'unsupported' as const, 501],
    ['no image eraser is wired', undefined, 501],
  ])('keeps the record when %s', async (_label, eraser, status) => {
    const { calls, upstreamFetch } = await imagingServer()
    const result = await eraseRecord(imagingRequest(upstreamFetch, eraser))
    expect(result.status).toBe(status)
    expect(calls.some((c) => c.startsWith('DELETE') || c.startsWith('PUT'))).toBe(false)
  })
})
