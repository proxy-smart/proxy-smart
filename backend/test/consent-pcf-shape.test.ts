// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import type { CodeableConcept, Coding, Consent, ConsentProvision, ConsentProvisionActor, Period, Reference } from 'fhir/r4'
import { consentRuling, decidingConsent, type ConsentOperation, type ConsentRequest } from '../src/lib/consent/provision-rules'

const ROLE_SYSTEM = 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType'
const ACTION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/consentaction'
const SERVER = 'https://fhir.example/fhir'

const actor = (role: string, reference: Reference): ConsentProvisionActor => ({ role: { coding: [{ system: ROLE_SYSTEM, code: role }] }, reference })
const action = (code: string): CodeableConcept => ({ coding: [{ system: ACTION_SYSTEM, code }] })
const resourceClass = (code: string): Coding => ({ system: 'http://hl7.org/fhir/resource-types', code })
const consent = (id: string, provision: ConsentProvision): Consent => ({
  resourceType: 'Consent', id, status: 'active', scope: { coding: [{ code: 'patient-privacy' }] }, category: [{ coding: [{ code: '59284-0' }] }], provision,
})

const doctor = { reference: 'Practitioner/dr-1', display: 'Dr Example' }
const custodian = { reference: 'Organization/max-health' }
const holder = { display: 'Dr Example, any holder of the share link' }
const year: Period = { start: '2026-12-21', end: '2027-12-21' }
const month: Period = { start: '2026-12-21T22:54:25.511Z', end: '2027-01-21T00:00:00.000Z' }

interface ShapePair {
  name: string
  legacy: Consent
  pcf: Consent
}

const FIXTURES: readonly ShapePair[] = [
  {
    name: 'consent-app read grant',
    legacy: consent('grant', {
      period: year,
      actor: [actor('PRCP', doctor)],
      action: [action('access')],
      class: [resourceClass('Observation'), resourceClass('Condition')],
      provision: [{ type: 'permit' }],
    }),
    pcf: consent('grant', {
      type: 'deny',
      actor: [actor('IRCP', doctor)],
      period: year,
      provision: [{ type: 'permit', period: year, action: [action('access')], class: [resourceClass('Observation'), resourceClass('Condition')] }],
    }),
  },
  {
    name: 'consent-app write grant',
    legacy: consent('grant-write', {
      period: { start: '2026-12-21' },
      actor: [actor('PRCP', doctor)],
      action: [action('collect')],
      class: [resourceClass('Observation')],
      provision: [{ type: 'permit' }],
    }),
    pcf: consent('grant-write', {
      type: 'deny',
      actor: [actor('IRCP', doctor)],
      period: { start: '2026-12-21' },
      provision: [{ type: 'permit', action: [action('collect')], class: [resourceClass('Observation')] }],
    }),
  },
  {
    name: 'typed-root grant',
    legacy: consent('typed-grant', {
      type: 'permit',
      actor: [actor('PRCP', doctor)],
      action: [action('access'), action('correct')],
      class: [resourceClass('ImagingStudy')],
    }),
    pcf: consent('typed-grant', {
      type: 'deny',
      actor: [actor('IRCP', doctor)],
      provision: [{ type: 'permit', action: [action('access'), action('correct')], class: [resourceClass('ImagingStudy')] }],
    }),
  },
  {
    name: 'seeded grant',
    legacy: consent('seed', { actor: [actor('PRCP', doctor)], action: [action('access')], provision: [{ type: 'permit' }] }),
    pcf: consent('seed', { type: 'deny', actor: [actor('IRCP', doctor)], provision: [{ type: 'permit', action: [action('access')] }] }),
  },
  {
    name: 'whole-record share',
    legacy: consent('share-whole', { period: month, actor: [actor('IRCP', holder)], action: [action('access')], provision: [{ type: 'permit' }] }),
    pcf: consent('share-whole', { type: 'deny', actor: [actor('IRCP', holder)], period: month, provision: [{ type: 'permit', period: month, action: [action('access')] }] }),
  },
  {
    name: 'study share with uploads',
    legacy: consent('share-study', {
      period: month,
      actor: [actor('IRCP', holder)],
      action: [action('access'), action('collect')],
      class: [resourceClass('ImagingStudy')],
      provision: [{ type: 'permit' }],
    }),
    pcf: consent('share-study', {
      type: 'deny',
      actor: [actor('IRCP', holder)],
      period: month,
      provision: [{ type: 'permit', period: month, action: [action('access'), action('collect')], class: [resourceClass('ImagingStudy')] }],
    }),
  },
  {
    name: 'record custody',
    legacy: consent('custody', { period: { start: '2026-12-21T10:00:00Z' }, actor: [actor('CST', custodian)], provision: [{ type: 'permit' }] }),
    pcf: consent('custody', {
      type: 'permit',
      period: { start: '2026-12-21T10:00:00Z' },
      actor: [actor('IRCP', custodian)],
      provision: [{ type: 'permit', actor: [actor('CST', custodian)] }],
    }),
  },
]

const REQUESTERS: readonly Partial<ConsentRequest>[] = [
  { fhirUser: 'Practitioner/dr-1' },
  { fhirUser: 'Practitioner/dr-2' },
  { fhirUser: 'Person/p1', practitioner: 'Practitioner/dr-1' },
  { fhirUser: null, clientId: 'dr-1' },
  { fhirUser: 'Practitioner/staff', organizations: new Set(['max-health']) },
  { fhirUser: 'Practitioner/staff', organizations: new Set(['other-clinic']) },
]
const RESOURCE_TYPES: readonly (string | null)[] = ['Observation', 'Condition', 'ImagingStudy', 'Encounter', null]
const OPERATIONS: readonly ConsentOperation[] = ['read', 'add', 'change']
const INSTANTS: readonly number[] = ['2026-12-01T00:00:00Z', '2026-12-22T12:00:00Z', '2027-02-01T00:00:00Z', '2028-01-01T00:00:00Z'].map(Date.parse)

interface Case {
  request: ConsentRequest
  now: number
}

const CASES: readonly Case[] = REQUESTERS.flatMap((requester) => RESOURCE_TYPES.flatMap((resourceType) => OPERATIONS.flatMap((operation) =>
  INSTANTS.map((now) => ({
    now,
    request: { clientId: 'viewer', fhirUser: null, practitioner: null, organizations: new Set<string>(), resourceType, operation, serverUrl: SERVER, ...requester },
  })))))

describe('a consent in the PCF shape decides as it did in the shape before PCF', () => {
  it.each(FIXTURES.map((pair) => [pair.name, pair] as const))('%s', (_name, { legacy, pcf }) => {
    for (const { request, now } of CASES) {
      expect({ request, now, ruling: consentRuling(pcf, request, now) }).toEqual({ request, now, ruling: consentRuling(legacy, request, now) })
    }
  })

  it('permits through each grant and the custody consent, and through no share', () => {
    const permits = (pair: ShapePair) => CASES.filter(({ request, now }) => consentRuling(pair.pcf, request, now) === 'permit').length
    expect(Object.fromEntries(FIXTURES.map((pair) => [pair.name, permits(pair) > 0]))).toEqual({
      'consent-app read grant': true,
      'consent-app write grant': true,
      'typed-root grant': true,
      'seeded grant': true,
      'whole-record share': false,
      'study share with uploads': false,
      'record custody': true,
    })
  })

  it('decides alike for every pair of consents a patient holds at once', () => {
    for (const first of FIXTURES) {
      for (const second of FIXTURES) {
        for (const { request, now } of CASES) {
          const legacy = decidingConsent([first.legacy, second.legacy], request, now)?.ruling ?? null
          const pcf = decidingConsent([first.pcf, second.pcf], request, now)?.ruling ?? null
          const mixed = decidingConsent([first.legacy, second.pcf], request, now)?.ruling ?? null
          expect({ pair: [first.name, second.name], request, now, pcf, mixed }).toEqual({ pair: [first.name, second.name], request, now, pcf: legacy, mixed: legacy })
        }
      }
    }
  })
})

describe('a base deny', () => {
  const now = Date.parse('2026-12-22T12:00:00Z')
  const request = (resourceType: string): ConsentRequest => ({
    clientId: 'viewer', fhirUser: 'Practitioner/dr-1', practitioner: null, organizations: new Set(), resourceType, operation: 'read', serverUrl: SERVER,
  })
  const grantOf = (id: string, type: string) => consent(id, {
    type: 'deny', actor: [actor('IRCP', doctor)], provision: [{ type: 'permit', class: [resourceClass(type)] }],
  })

  it('scoped to a recipient grants its exceptions and vetoes no other consent', () => {
    const observations = grantOf('obs', 'Observation')
    const conditions = grantOf('cond', 'Condition')
    expect(consentRuling(observations, request('Condition'), now)).toBeNull()
    expect(decidingConsent([observations, conditions], request('Condition'), now)).toMatchObject({ consent: { id: 'cond' }, ruling: 'permit' })
    expect(decidingConsent([observations, conditions], request('Encounter'), now)).toBeUndefined()
  })

  it('still lets an explicit nested deny veto every other consent', () => {
    const exception = consent('except', {
      type: 'deny', actor: [actor('IRCP', doctor)], provision: [{ type: 'permit' }, { type: 'deny', class: [resourceClass('Condition')] }],
    })
    expect(decidingConsent([exception, grantOf('cond', 'Condition')], request('Condition'), now)).toMatchObject({ consent: { id: 'except' }, ruling: 'deny' })
  })

  it('without exceptions is a dissent from its recipient, and without a recipient a dissent from everyone', () => {
    const dissent = consent('dissent', { type: 'deny', actor: [actor('IRCP', doctor)] })
    expect(decidingConsent([dissent, grantOf('cond', 'Condition')], request('Condition'), now)).toMatchObject({ consent: { id: 'dissent' }, ruling: 'deny' })
    const optOut = consent('opt-out', { type: 'deny', provision: [{ type: 'permit', actor: [actor('IRCP', doctor)], purpose: [{ code: 'BTG' }] }] })
    expect(decidingConsent([optOut, grantOf('cond', 'Condition')], request('Condition'), now)).toMatchObject({ consent: { id: 'opt-out' }, ruling: 'deny' })
  })

  it('still denies on a period it cannot read', () => {
    const garbled = consent('garbled', { type: 'deny', actor: [actor('IRCP', doctor)], period: { end: 'soon' }, provision: [{ type: 'permit' }] })
    expect(consentRuling(garbled, request('Observation'), now)).toBe('deny')
  })
})
