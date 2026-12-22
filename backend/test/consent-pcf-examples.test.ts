// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Consent } from 'fhir/r4'
import {
  consentRuling, decidingConsent, isR4Consent, periodSpan, type ConsentRecord, type ConsentRequest,
} from '../src/lib/consent/provision-rules'
import { isFhirConsent } from '../src/lib/consent/types'

const FIXTURES = join(import.meta.dir, 'fixtures', 'ihe-pcf')
const SERVER = 'https://fhir.example/fhir'
const NOW = Date.parse('2026-12-22T12:00:00Z')
const IRCP = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'IRCP' }] }

function example(id: string): Consent {
  const parsed: unknown = JSON.parse(readFileSync(join(FIXTURES, `Consent-${id}.json`), 'utf8'))
  if (!isFhirConsent(parsed) || !isR4Consent(parsed)) throw new Error(`${id} is not an R4 Consent`)
  return parsed
}

/** The example's rule with its recipient named and no purpose of use, which no SMART request states. */
function scopedTo(consent: Consent, reference: string): Consent {
  const { purpose: _purpose, ...rule } = consent.provision ?? {}
  return { ...consent, provision: { ...rule, actor: [{ role: IRCP, reference: { reference } }] } }
}

const grantTo = (reference: string): Consent => ({
  resourceType: 'Consent', id: 'grant', status: 'active', scope: {}, category: [],
  provision: { type: 'deny', actor: [{ role: IRCP, reference: { reference } }], provision: [{ type: 'permit' }] },
})

const request = (record?: ConsentRecord, overrides: Partial<ConsentRequest> = {}): ConsentRequest => ({
  clientId: 'viewer', fhirUser: 'Practitioner/ex-practitioner', practitioner: null, organizations: new Set(),
  resourceType: 'Observation', operation: 'read', serverUrl: SERVER, record, ...overrides,
})

const record = (reference: string, overrides: Partial<ConsentRecord> = {}): ConsentRecord => ({
  type: reference.split('/')[0] ?? reference, reference, authored: periodSpan({ start: '2022-06-01', end: '2022-06-01' }), related: new Set(['Patient/ex-patient']), author: 'Practitioner/ex-author', ...overrides,
})

const alcohol = record('Observation/ex-alcoholUse')
const weight = record('Observation/ex-weight')
const other = record('Observation/elsewhere')
const inEncounter = record('Observation/ex-bloodPressure', { related: new Set(['Patient/ex-patient', 'Encounter/ex-encounter']) })
const byPractitioner = record('Observation/ex-bloodSugar', { author: 'Practitioner/ex-practitioner' })
const from2023 = record('Observation/later', { authored: periodSpan({ start: '2023-03-01', end: '2023-03-01' }) })

const decides = (consents: Consent[], on?: ConsentRecord) => decidingConsent(consents, request(on), NOW)?.ruling ?? null

describe('IHE PCF Intermediate examples', () => {
  it('grant nothing as written: they name no recipient and limit the purpose of use, which the proxy cannot evaluate', () => {
    for (const id of ['data', 'encounter', 'authoredby', 'timeframe', 'not-data', 'not-encounter', 'not-authoredby', 'not-timeframe']) {
      for (const on of [undefined, alcohol, weight, inEncounter, byPractitioner, from2023]) {
        expect({ id, ruling: consentRuling(example(`ex-consent-intermediate-${id}`), request(on), NOW) }).not.toEqual({ id, ruling: 'permit' })
      }
    }
    const research = example('ex-consent-intermediate-purpose')
    expect(consentRuling(research, request(undefined, { fhirUser: 'Practitioner/staff', organizations: new Set(['ex-org-researcher']) }), NOW)).toBeNull()
  })

  describe('permit, once the recipient is named, exactly the data PCF documents', () => {
    it('ex-consent-intermediate-data: the itemized records', () => {
      const consent = scopedTo(example('ex-consent-intermediate-data'), 'Practitioner/ex-practitioner')
      expect(decides([consent])).toBe('per-record')
      expect(decides([consent], weight)).toBe('permit')
      expect(decides([consent], alcohol)).toBe('permit')
      expect(decides([consent], other)).toBeNull()
    })

    it('ex-consent-intermediate-encounter: records related to the encounter', () => {
      const consent = scopedTo(example('ex-consent-intermediate-encounter'), 'Practitioner/ex-practitioner')
      expect(decides([consent], inEncounter)).toBe('permit')
      expect(decides([consent], weight)).toBeNull()
    })

    it('ex-consent-intermediate-authoredby: records the practitioner authored', () => {
      const consent = scopedTo(example('ex-consent-intermediate-authoredby'), 'Practitioner/ex-practitioner')
      expect(decides([consent], byPractitioner)).toBe('permit')
      expect(decides([consent], weight)).toBeNull()
      expect(decides([consent], record('Observation/unknown', { author: null }))).toBeNull()
    })

    it('ex-consent-intermediate-timeframe: records authored within 2022', () => {
      const consent = scopedTo(example('ex-consent-intermediate-timeframe'), 'Practitioner/ex-practitioner')
      expect(decides([consent], weight)).toBe('permit')
      expect(decides([consent], from2023)).toBeNull()
    })
  })

  describe('take out of any grant exactly the data PCF documents', () => {
    const grant = grantTo('Practitioner/ex-practitioner')

    it('ex-consent-intermediate-not-data: the alcohol-use observation', () => {
      const consents = [example('ex-consent-intermediate-not-data'), grant]
      expect(decides(consents)).toBe('per-record')
      expect(decides(consents, alcohol)).toBe('deny')
      expect(decides(consents, weight)).toBe('permit')
    })

    it('ex-consent-intermediate-not-encounter: records related to the encounter', () => {
      const consents = [example('ex-consent-intermediate-not-encounter'), grant]
      expect(decides(consents, inEncounter)).toBe('deny')
      expect(decides(consents, weight)).toBe('permit')
    })

    it('ex-consent-intermediate-not-authoredby: records the practitioner authored, and any whose author is unknown', () => {
      const consents = [example('ex-consent-intermediate-not-authoredby'), grant]
      expect(decides(consents, byPractitioner)).toBe('deny')
      expect(decides(consents, weight)).toBe('permit')
      expect(decides(consents, record('Observation/unknown', { author: null }))).toBe('deny')
    })

    it('ex-consent-intermediate-not-timeframe: records authored within 2022', () => {
      const consents = [example('ex-consent-intermediate-not-timeframe'), grant]
      expect(decides(consents, weight)).toBe('deny')
      expect(decides(consents, from2023)).toBe('permit')
    })
  })

  it('ex-dissent-intermediate-break-glass: denies everyone, since break-glass is a purpose of use the proxy cannot evaluate', () => {
    const dissent = example('ex-dissent-intermediate-break-glass')
    expect(decides([dissent, grantTo('Practitioner/ex-practitioner')], weight)).toBe('deny')
    const privileged = request(weight, { fhirUser: 'Practitioner/staff', organizations: new Set(['ex-privilegedUsers']) })
    expect(decidingConsent([dissent], privileged, NOW)?.ruling).toBe('deny')
  })

  it('ex-consent-basic-reject: a dissent with no recipient vetoes every grant', () => {
    expect(decides([example('ex-consent-basic-reject'), grantTo('Practitioner/ex-practitioner')], weight)).toBe('deny')
  })
})
