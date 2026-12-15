// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { allPages, fhir, leaks, nextLink, patientManifest, resourcesNaming, userToken, type RecordManifest, type Tokens } from './client'
import { PATIENT_A, PATIENT_B, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const B = PATIENT_B.patientId
const A = PATIENT_A.patientId
const B_OBSERVATION = 'Observation/max-bp-latest'
const B_ENCOUNTER = 'Encounter/max-annual-checkup'

/** Reads naming Patient B that a token confined to Patient A must refuse outright. */
const REFUSED = [
  `Patient/${B}`,
  B_OBSERVATION,
  B_ENCOUNTER,
  `Patient/${B}/$everything`,
  `Patient/${B}/Observation`,
  `Patient/${B}/_history`,
  `${B_OBSERVATION}/_history`,
  'Observation/_history',
  '_history',
]

/** Searches a token confined to Patient A may answer, but only with Patient A's records. */
const NARROWED = [
  `Observation?patient=${B}`,
  `Observation?subject=Patient/${B}`,
  `Observation?subject:Patient=${B}`,
  `Observation?patient=${A},${B}`,
  `Observation?patient=${A}&patient=${B}`,
  `Observation?_id=${B_OBSERVATION.split('/')[1]}`,
  'Observation?patient.name=Berger',
  `Patient?_id=${B}`,
  `Patient?_id=${B}&_revinclude=Observation:patient`,
  'Patient?_has:Observation:patient:status=final',
  'Observation?_include=Observation:patient',
  'Observation?_include=*',
  'Encounter?_include=Encounter:subject',
  'Observation?_revinclude=Provenance:target',
  'Observation?_count=100',
  'Condition',
]

describe.skipIf(!live)('patient compartment across nodes', () => {
  const env = () => requireStack(live)
  let a: Tokens
  let b: Tokens
  let manifest: RecordManifest

  beforeAll(async () => {
    manifest = await patientManifest(env(), PATIENT_B, B)
    a = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    b = await userToken(env(), env().nodes[1], PATIENT_B, 'openid fhirUser patient/*.read')
  })

  it('issues each patient token for its own patient (control)', async () => {
    expect([a.patient, b.patient]).toEqual([A, B])
    for (const node of env().nodes) {
      const own = await fhir(env(), node, a.accessToken, 'Observation')
      expect(own.status).toBe(200)
      expect(resourcesNaming(own.body, A).length).toBeGreaterThan(0)
    }
  })

  for (const path of REFUSED) {
    it(`refuses Patient A: GET ${path} on every node`, async () => {
      for (const node of env().nodes) {
        const res = await fhir(env(), node, a.accessToken, path)
        expect(res.status, `${node} ${path}`).toBeOneOf([403, 404])
        expect(leaks(manifest, res)).toEqual([])
      }
    })
  }

  for (const path of NARROWED) {
    it(`gives Patient A nothing of Patient B: GET ${path} on every node`, async () => {
      for (const node of env().nodes) {
        const res = await fhir(env(), node, a.accessToken, path)
        expect(res.status, `${node} ${path}`).toBeOneOf([200, 400, 403])
        expect(leaks(manifest, res), `${node} ${path}`).toEqual([])
      }
    })
  }

  it('gives Patient A nothing of Patient B through POST _search', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, a.accessToken, 'Observation/_search', { form: { patient: B, _count: '50' } })
      expect(res.status).toBeOneOf([200, 403])
      expect(leaks(manifest, res)).toEqual([])
    }
  })

  it('refuses a paging link minted for Patient B to Patient A on either node, and serves it to B on the other node', async () => {
    const first = await fhir(env(), env().nodes[0], b.accessToken, 'Observation?_count=5')
    expect(resourcesNaming(first.body, B).length).toBe(5)
    const next = nextLink(env(), first.body)
    expect(next).toContain('_getpages')
    for (const node of env().nodes) {
      const stolen = await fhir(env(), node, a.accessToken, next ?? '')
      expect(stolen.status).toBe(403)
      expect(leaks(manifest, stolen)).toEqual([])
    }
    const own = await fhir(env(), env().nodes[1], b.accessToken, next ?? '')
    expect(own.status).toBe(200)
    expect(resourcesNaming(own.body, B).length).toBeGreaterThan(0)
  })

  it('keeps every page of Patient A\'s own search to Patient A', async () => {
    const pages = await allPages(env(), a.accessToken, 'Observation?_count=1')
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) {
      expect(page.status).toBe(200)
      expect(leaks(manifest, page)).toEqual([])
    }
  })
})

describe.skipIf(!live)('practitioner without a consent from the patient', () => {
  const env = () => requireStack(live)
  let doctor: Tokens
  let manifest: RecordManifest

  beforeAll(async () => {
    manifest = await patientManifest(env(), PATIENT_B, B)
    doctor = await userToken(env(), env().nodes[0], seeded(PRACTITIONER), 'openid fhirUser user/*.read')
  })

  it('reads the patient whose Consent names the practitioner (control)', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, doctor.accessToken, `Patient/${A}`)
      expect(res.status).toBe(200)
      expect(resourcesNaming(res.body, A)).toEqual([`Patient/${A}`])
    }
  })

  for (const path of [`Patient/${B}`, `Patient/${B}/$everything`, `Patient/${B}/_history`, B_OBSERVATION]) {
    it(`refuses GET ${path} on every node`, async () => {
      for (const node of env().nodes) {
        const res = await fhir(env(), node, doctor.accessToken, path)
        expect(res.status, `${node} ${path}`).toBeOneOf([403, 404])
        expect(leaks(manifest, res)).toEqual([])
      }
    })
  }

  for (const path of [`Observation?patient=${B}`, 'Observation', 'Observation?_include=Observation:patient', '_history']) {
    it(`returns no record of the unassigned patient on any page of GET ${path}`, async () => {
      const pages = await allPages(env(), doctor.accessToken, path)
      expect(pages.length).toBeGreaterThan(0)
      for (const page of pages) {
        expect(page.status).toBeOneOf([200, 403])
        expect(leaks(manifest, page)).toEqual([])
      }
    })
  }
})
