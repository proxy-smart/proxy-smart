// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import {
  ACCESS_REQUEST_TASK, PATIENT_LOOKUP_LIMIT, chartProbes, confineDemographics, consentAppReads, demographicsOf, isExemptClient, isOwnAccessRequest,
  patientLookupOf, withDemographics,
  type DemographicsScreen,
} from '../src/lib/consent/consent-app-access'
import { makeConsentConfig } from './helpers/consent'

const CONSENT_APP = 'consent-app'
const config = makeConsentConfig({ appClientId: CONSENT_APP, exemptClients: [CONSENT_APP, 'trusted-backend'] })

describe('the consent app\'s access to a patient who has not consented', () => {
  it('keeps an administrator\'s exemption for other clients and does not let it cover the consent app', () => {
    expect(isExemptClient(config, 'trusted-backend')).toBe(true)
    expect(isExemptClient(config, CONSENT_APP)).toBe(false)
    expect(isExemptClient(makeConsentConfig({ exemptClients: [CONSENT_APP] }), CONSENT_APP)).toBe(true)
  })

  it('answers the consent app\'s Patient reads and multi-type reads record by record, and nothing else and no other client', () => {
    expect(consentAppReads(config, CONSENT_APP, 'Patient')).toBe(true)
    expect(consentAppReads(config, CONSENT_APP, null)).toBe(true)
    for (const type of ['Observation', 'Condition', 'Task', 'Consent']) expect(consentAppReads(config, CONSENT_APP, type)).toBe(false)
    expect(consentAppReads(config, 'other-app', 'Patient')).toBe(false)
    expect(consentAppReads(makeConsentConfig(), CONSENT_APP, 'Patient')).toBe(false)
  })

  it('lets the Patient through to the demographics screen and leaves every other record to the patient\'s consents', async () => {
    const decide = withDemographics()
    expect(await decide({ resourceType: 'Patient', id: 'b' }, '')).toBe('permit')
    expect(await decide({ resourceType: 'Observation', id: 'o' }, '')).toBe('deny')
    expect(await withDemographics(async () => 'permit')({ resourceType: 'Observation', id: 'o' }, '')).toBe('permit')
  })

  it('counts an exact identifier, or a name with an exact birth date, as a lookup and anything else as browsing', () => {
    const lookup = (query: string) => patientLookupOf(new URLSearchParams(query))
    for (const query of ['identifier=sys|1', 'identifier=1', 'name=Berger&birthdate=1995-01-01', 'family=B&birthdate=eq1995-01-01', 'given:exact=J&birthdate=1995-01-01']) {
      expect(lookup(query), query).toBe('targeted')
    }
    for (const query of ['', 'name=Berger', 'birthdate=1995-01-01', 'name=B&birthdate=gt1990-01-01', 'name=B&birthdate=1995', 'identifier=1,2',
      'identifier=1&identifier=2', 'identifier=', 'name:contains=B&birthdate=1995-01-01', 'name=A,B&birthdate=1995-01-01', '_id=b', 'gender=male']) {
      expect(lookup(query), query).toBe('browse')
    }
  })

  it('keeps only name, birth date, gender and MRN of a patient, marked as a subset', () => {
    const mrn = { type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] }, system: 's', value: '1' }
    const trimmed = demographicsOf({
      resourceType: 'Patient', id: 'b', meta: { versionId: '3', source: 'x' }, text: { div: '' }, name: [{ family: 'B', extension: [{}] }],
      birthDate: '1995-01-01', gender: 'male', identifier: [mrn, { system: 'ssn', value: '9' }], address: [{}], telecom: [{}], extension: [{}],
      contact: [{}], photo: [{}], link: [{}], generalPractitioner: [{}], managingOrganization: {},
    })
    expect(Object.keys(trimmed).sort()).toEqual(['birthDate', 'gender', 'id', 'identifier', 'meta', 'name', 'resourceType'])
    expect(trimmed.identifier).toEqual([mrn])
    expect(trimmed.name).toEqual([{ family: 'B' }])
    expect(trimmed.meta).toEqual({ tag: [expect.objectContaining({ code: 'SUBSETTED' })] })
  })

  describe('confining an answer', () => {
    const patient = (id: string) => ({ resourceType: 'Patient', id, address: [{}] })
    const bundle = (ids: string[], extra: Record<string, unknown> = {}) => ({ resourceType: 'Bundle', type: 'searchset', total: ids.length, entry: ids.map((id) => ({ resource: patient(id) })), ...extra })
    const screen = (lookup: DemographicsScreen['lookup'], requested = false, shown: string[] = []): DemographicsScreen => ({
      lookup, unconsented: async (p) => p.id !== 'consented', requested: async () => requested, shown: (id) => { shown.push(id) },
    })
    const resources = (body: unknown) => (body && typeof body === 'object' && 'entry' in body && Array.isArray(body.entry) ? body.entry.map((e: { resource: Record<string, unknown> }) => e.resource) : [])

    it('trims and reports the patients a lookup finds, and leaves the consented ones whole', async () => {
      const shown: string[] = []
      const { body } = await confineDemographics({ status: 200, body: bundle(['b', 'consented']) }, screen('targeted', false, shown))
      const [b, consented] = resources(body)
      expect(b.address).toBeUndefined()
      expect(consented.address).toEqual([{}])
      expect(shown).toEqual(['b'])
      expect(body).not.toHaveProperty('total')
    })

    it('leaves out every patient who has not consented from a search that browses', async () => {
      const { body } = await confineDemographics({ status: 200, body: bundle(['b', 'c', 'consented']) }, screen('browse'))
      expect(resources(body).map((r: Record<string, unknown>) => r.id)).toEqual(['consented'])
    })

    it('leaves them all out, with an outcome, when a lookup matches more than it may list or has another page', async () => {
      const crowd = Array.from({ length: PATIENT_LOOKUP_LIMIT + 1 }, (_, i) => `p${i}`)
      for (const answer of [bundle(crowd), bundle(['b'], { link: [{ relation: 'next', url: 'x' }] })]) {
        const types = resources((await confineDemographics({ status: 200, body: answer }, screen('targeted'))).body).map((r: Record<string, unknown>) => r.resourceType)
        expect(types).toEqual(['OperationOutcome'])
      }
    })

    it('reads a patient by id only after an access request, and then trimmed', async () => {
      expect((await confineDemographics({ status: 200, body: patient('b') }, screen('browse'))).status).toBe(403)
      const { status, body } = await confineDemographics({ status: 200, body: patient('b') }, screen('browse', true))
      expect(status).toBe(200)
      expect(body).not.toHaveProperty('address')
      expect((await confineDemographics({ status: 200, body: patient('consented') }, screen('browse'))).body).toEqual(patient('consented'))
    })
  })

  it('recognises an access request only when it is coded so and the caller filed it', () => {
    const base = 'https://fhir.example.com/fhir'
    const request = { resourceType: 'Task', code: { coding: [ACCESS_REQUEST_TASK] }, for: { reference: 'Patient/c' }, requester: { reference: 'Practitioner/dr' } }
    expect(isOwnAccessRequest(request, 'Practitioner/dr', base)).toBe(true)
    expect(isOwnAccessRequest(request, 'Practitioner/other', base)).toBe(false)
    expect(isOwnAccessRequest({ ...request, code: { coding: [{ system: ACCESS_REQUEST_TASK.system, code: 'other' }] } }, 'Practitioner/dr', base)).toBe(false)
    expect(isOwnAccessRequest({ ...request, resourceType: 'ServiceRequest' }, 'Practitioner/dr', base)).toBe(false)
    expect(isOwnAccessRequest({ ...request, requester: undefined }, 'Practitioner/dr', base)).toBe(false)
  })

  it('names the search parameters that would probe the chart, for the consent app only', () => {
    expect(chartProbes(config, CONSENT_APP, ['name', '_has:Observation:subject:code', '_filter', '_count'])).toEqual(['_has:Observation:subject:code', '_filter'])
    expect(chartProbes(config, 'other-app', ['_has:Observation:subject:code'])).toEqual([])
  })
})
