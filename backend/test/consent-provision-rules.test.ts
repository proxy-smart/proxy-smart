// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import type { Consent, ConsentProvision, ConsentProvisionActor, Reference } from 'fhir/r4'
import type { Consent as ConsentR5 } from 'fhir/r5'
import {
  consentOperation, consentRuling, namesAnAuthor, namesAnOrganization, periodCovers, periodSpan, type ConsentRecord, type ConsentRequest,
} from '../src/lib/consent/provision-rules'
import { action, actor, resourceClass } from './helpers/consent-pcf-fixtures'

const NOW = Date.parse('2026-10-30T12:00:00Z')

const request = (overrides: Partial<ConsentRequest> = {}): ConsentRequest => ({
  clientId: 'viewer',
  fhirUser: 'Practitioner/dr-1',
  practitioner: null,
  organizations: new Set(),
  resourceType: 'Observation',
  operation: 'read',
  serverUrl: 'https://fhir.example/fhir',
  ...overrides,
})

const consent = (provision: ConsentProvision, extra: Partial<Consent> = {}): Consent => ({
  resourceType: 'Consent',
  id: 'c1',
  status: 'active',
  scope: { coding: [{ code: 'patient-privacy' }] },
  category: [{ coding: [{ code: '59284-0' }] }],
  ...extra,
  provision,
})

const r5Consent = (extra: Partial<ConsentR5>): ConsentR5 => ({ resourceType: 'Consent', id: 'c5', status: 'active', ...extra })

const named = (reference: Reference): ConsentProvisionActor => actor('IRCP', reference)
const toDoctor = named({ reference: 'Practitioner/dr-1' })
const grantOf = (exception: ConsentProvision, base: ConsentProvision = {}): ConsentProvision =>
  ({ type: 'deny', actor: [toDoctor], ...base, provision: [{ type: 'permit', ...exception }] })

describe('periodCovers', () => {
  it('treats a date-only end as lasting through that whole day', () => {
    expect(periodCovers({ start: '2026-10-01', end: '2026-10-30' }, NOW)).toBe('covers')
    expect(periodCovers({ end: '2026-10-29' }, NOW)).toBe('outside')
  })

  it('reads year and year-month precision as their full span', () => {
    expect(periodCovers({ start: '2026', end: '2026' }, NOW)).toBe('covers')
    expect(periodCovers({ end: '2026-09' }, NOW)).toBe('outside')
    expect(periodCovers({ start: '2026-11' }, NOW)).toBe('outside')
  })

  it('compares instants exactly', () => {
    expect(periodCovers({ end: '2026-10-30T11:59:59Z' }, NOW)).toBe('outside')
    expect(periodCovers({ start: '2026-10-30T12:00:00+01:00' }, NOW)).toBe('covers')
  })

  it('reports a bound it cannot read', () => {
    expect(periodCovers({ end: 'next tuesday' }, NOW)).toBe('invalid')
    expect(periodCovers({ start: '2026-13-01' }, NOW)).toBe('invalid')
  })

  it('treats a missing period as always in force', () => {
    expect(periodCovers(undefined, NOW)).toBe('covers')
  })
})

describe('consentRuling', () => {
  it('permits through a grant: a base deny to its recipient with the grant as its exception', () => {
    const grant = consent(grantOf(
      { period: { start: '2026-10-01', end: '2026-10-30' }, action: [action('access')], class: [resourceClass('Observation')] },
      { period: { start: '2026-10-01', end: '2026-10-30' } },
    ))
    expect(consentRuling(grant, request(), NOW)).toBe('permit')
    expect(consentRuling(grant, request({ resourceType: 'Condition' }), NOW)).toBeNull()
  })

  it('lets a nested deny take a resource type back out of a permit', () => {
    const grant = consent({
      type: 'permit',
      actor: [toDoctor],
      provision: [{ type: 'deny', class: [resourceClass('Observation')] }],
    })
    expect(consentRuling(grant, request(), NOW)).toBe('deny')
    expect(consentRuling(grant, request({ resourceType: 'Condition' }), NOW)).toBe('permit')
  })

  it('denies on an active Consent not in the PCF shape, and rules nothing on an inactive one', () => {
    const outOfShape: ConsentProvision[] = [
      { provision: [{ type: 'permit', actor: [toDoctor], class: [resourceClass('Condition')] }] },
      { type: 'permit', actor: [toDoctor], action: [action('access')] },
      { type: 'permit', actor: [toDoctor], class: [resourceClass('Observation')] },
      { type: 'permit', actor: [actor('PRCP', { reference: 'Practitioner/dr-1' })] },
      { type: 'deny', actor: [toDoctor], provision: [{ class: [resourceClass('Observation')] }] },
    ]
    for (const provision of outOfShape) {
      expect(consentRuling(consent(provision), request({ resourceType: 'Encounter' }), NOW)).toBe('deny')
      expect(consentRuling(consent(provision, { status: 'inactive' }), request({ resourceType: 'Encounter' }), NOW)).toBeNull()
    }
  })

  it('lets a deny sibling win over a permit sibling', () => {
    const grant = consent({
      type: 'deny',
      actor: [toDoctor],
      provision: [{ type: 'permit' }, { type: 'deny' }],
    })
    expect(consentRuling(grant, request(), NOW)).toBe('deny')
  })

  it('grants nothing when no rule on the path names the requester', () => {
    expect(consentRuling(consent({ type: 'permit' }), request(), NOW)).toBeNull()
    expect(consentRuling(consent({ type: 'permit', actor: [named({ display: 'Any holder' })] }), request(), NOW)).toBeNull()
  })

  it('applies an actor-less deny to everyone', () => {
    const grant = consent({ type: 'permit', actor: [toDoctor], provision: [{ type: 'deny' }] })
    expect(consentRuling(grant, request(), NOW)).toBe('deny')
  })

  it('matches actors exactly, not by substring', () => {
    const grant = consent({ type: 'permit', actor: [named({ reference: 'Organization/viewer-admin' })] })
    expect(consentRuling(grant, request({ fhirUser: null }), NOW)).toBeNull()
    const own = consent({ type: 'permit', actor: [named({ reference: 'Organization/viewer' })] })
    expect(consentRuling(own, request({ fhirUser: null }), NOW)).toBe('permit')
    const lookalike = consent({ type: 'permit', actor: [named({ reference: 'Practitioner/dr-10' })] })
    expect(consentRuling(lookalike, request(), NOW)).toBeNull()
  })

  it('names a client by Device reference or identifier, and a user by absolute reference', () => {
    const device = consent({ type: 'permit', actor: [named({ reference: 'Device/viewer' })] })
    expect(consentRuling(device, request({ fhirUser: null }), NOW)).toBe('permit')
    const identifier = consent({ type: 'permit', actor: [named({ identifier: { value: 'viewer' } })] })
    expect(consentRuling(identifier, request({ fhirUser: null }), NOW)).toBe('permit')
    const absolute = consent({ type: 'permit', actor: [named({ reference: 'https://fhir.example/fhir/Practitioner/dr-1' })] })
    expect(consentRuling(absolute, request(), NOW)).toBe('permit')
  })

  it('names a clinician who signs in as a Person by the Practitioner that Person links to', () => {
    const grant = consent({ type: 'permit', actor: [toDoctor] })
    expect(consentRuling(grant, request({ fhirUser: 'Person/p1', practitioner: 'Practitioner/dr-1' }), NOW)).toBe('permit')
    expect(consentRuling(grant, request({ fhirUser: 'Person/p1', practitioner: 'Practitioner/dr-2' }), NOW)).toBeNull()
    expect(consentRuling(grant, request({ fhirUser: 'Person/p1' }), NOW)).toBeNull()
  })

  it('honours the actions a rule lists', () => {
    const ruling = (code: string, operation: ConsentRequest['operation']) =>
      consentRuling(consent(grantOf({ action: [action(code)] })), request({ operation }), NOW)
    expect(ruling('access', 'read')).toBe('permit')
    expect(ruling('access', 'add')).toBeNull()
    expect(ruling('access', 'change')).toBeNull()
    expect(ruling('disclose', 'read')).toBe('permit')
    expect(ruling('disclose', 'add')).toBeNull()
    expect(ruling('collect', 'add')).toBe('permit')
    expect(ruling('collect', 'read')).toBeNull()
    expect(ruling('collect', 'change')).toBeNull()
    expect(ruling('correct', 'read')).toBe('permit')
    expect(ruling('correct', 'add')).toBe('permit')
    expect(ruling('correct', 'change')).toBe('permit')
    const foreign = consent(grantOf({ action: [{ coding: [{ system: 'https://other.example/actions', code: 'correct' }] }] }))
    expect(consentRuling(foreign, request({ operation: 'change' }), NOW)).toBeNull()
  })

  it('names the members of an Organization actor by their Keycloak membership', () => {
    const holder = { reference: 'Organization/max-health' }
    const custodian = consent({ type: 'permit', actor: [named(holder)], provision: [{ type: 'permit', actor: [actor('CST', holder)] }] })
    expect(consentRuling(custodian, request({ operation: 'change' }), NOW)).toBeNull()
    expect(consentRuling(custodian, request({ operation: 'change', organizations: new Set(['max-health']) }), NOW)).toBe('permit')
    expect(consentRuling(custodian, request({ organizations: new Set(['other-clinic']) }), NOW)).toBeNull()
    const remote = consent({ type: 'permit', actor: [named({ reference: 'https://elsewhere.example/fhir/Organization/max-health' })] })
    expect(consentRuling(remote, request({ organizations: new Set(['max-health']) }), NOW)).toBeNull()
  })

  it('keeps a class-limited permit away from a write of no single type, but applies a class-limited deny', () => {
    const permit = consent(grantOf({ class: [resourceClass('Observation')] }))
    expect(consentRuling(permit, request({ resourceType: null, operation: 'add' }), NOW)).toBeNull()
    const deny = consent({ type: 'permit', actor: [toDoctor], provision: [{ type: 'deny', class: [resourceClass('Observation')] }] })
    expect(consentRuling(deny, request({ resourceType: null, operation: 'change' }), NOW)).toBe('deny')
  })

  describe('a class-limited rule on a read that returns several types', () => {
    const typed = (type: string): ConsentRecord => ({ type, reference: `${type}/r1`, authored: null, related: new Set(), author: null })
    const severalTypes = (type?: string) => request({ resourceType: null, ...(type && { record: typed(type) }) })
    const wholeRecordButObservations = consent({ type: 'permit', actor: [toDoctor], provision: [{ type: 'deny', class: [resourceClass('Observation')] }] })
    const patientOnly = consent(grantOf({ class: [resourceClass('Patient')] }))

    it('rules per record until each record is known', () => {
      expect(consentRuling(wholeRecordButObservations, severalTypes(), NOW)).toBe('per-record')
      expect(consentRuling(patientOnly, severalTypes(), NOW)).toBe('per-record')
    })

    it('settles each record by its own type', () => {
      expect(consentRuling(wholeRecordButObservations, severalTypes('Observation'), NOW)).toBe('deny')
      expect(consentRuling(wholeRecordButObservations, severalTypes('Condition'), NOW)).toBe('permit')
      expect(consentRuling(patientOnly, severalTypes('Patient'), NOW)).toBe('permit')
      expect(consentRuling(patientOnly, severalTypes('Observation'), NOW)).toBeNull()
    })

    it('leaves a rule without class unaffected', () => {
      const whole = consent({ type: 'permit', actor: [toDoctor] })
      expect(consentRuling(whole, severalTypes(), NOW)).toBe('permit')
    })
  })

  it('ignores rules outside their period and denies on a period it cannot read', () => {
    const expired = consent({ type: 'permit', actor: [toDoctor], period: { end: '2026-10-29' } })
    expect(consentRuling(expired, request(), NOW)).toBeNull()
    const garbled = consent({ type: 'permit', actor: [toDoctor], period: { end: 'soon' } })
    expect(consentRuling(garbled, request(), NOW)).toBe('deny')
  })

  describe.each([
    ['purpose', { purpose: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' }] }],
    ['securityLabel', { securityLabel: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality', code: 'N' }] }],
    ['code', { code: [{ coding: [{ system: 'http://loinc.org', code: '8867-4' }] }] }],
  ] satisfies [string, ConsentProvision][])('a rule narrowed by %s', (_element, narrowing) => {
    it('grants nothing as a permit', () => {
      expect(consentRuling(consent(grantOf(narrowing)), request(), NOW)).toBeNull()
    })

    it('grants nothing through a permit nested beneath it', () => {
      const narrowedRoot = consent({ type: 'deny', ...narrowing, provision: [{ type: 'permit', actor: [toDoctor] }] })
      expect(consentRuling(narrowedRoot, request(), NOW)).toBe('deny')
      const narrowedChild = consent({ type: 'permit', provision: [{ type: 'permit', actor: [toDoctor], ...narrowing }] })
      expect(consentRuling(narrowedChild, request(), NOW)).toBeNull()
    })

    it('still denies as a deny', () => {
      expect(consentRuling(consent({ type: 'deny', actor: [toDoctor], ...narrowing }), request(), NOW)).toBe('deny')
      const nestedDeny = consent({ type: 'permit', actor: [toDoctor], provision: [{ type: 'deny', ...narrowing }] })
      expect(consentRuling(nestedDeny, request(), NOW)).toBe('deny')
    })
  })

  describe('a rule narrowed by data or dataPeriod', () => {
    const span = (start: string, end = start) => periodSpan({ start, end })
    const record = (overrides: Partial<ConsentRecord> = {}): ConsentRecord => ({
      type: 'Observation',
      reference: 'Observation/o1',
      authored: span('2024-05-10'),
      related: new Set(['Patient/p1', 'Encounter/e1']),
      author: 'Practitioner/dr-2',
      ...overrides,
    })
    const ruling = (rule: ConsentProvision, on?: ConsentRecord) => consentRuling(consent(rule), request({ record: on }), NOW)
    const permit = (narrowing: ConsentProvision) => grantOf(narrowing)
    const deny = (narrowing: ConsentProvision): ConsentProvision => ({ type: 'permit', provision: [{ type: 'deny', ...narrowing }] })
    const about = (meaning: 'instance' | 'related' | 'authoredby' | 'dependents', reference: string) =>
      ({ data: [{ meaning, reference: { reference } }] })

    it('rules per record until the request carries one', () => {
      expect(ruling(permit({ dataPeriod: { start: '2024' } }))).toBe('per-record')
      expect(ruling(deny(about('instance', 'Observation/o1')))).toBe('per-record')
      const exception = { type: 'permit' as const, actor: [toDoctor], provision: [{ type: 'deny' as const, dataPeriod: { end: '2020' } }] }
      expect(ruling(exception)).toBe('per-record')
    })

    it('permits records authored wholly inside a dataPeriod', () => {
      expect(ruling(permit({ dataPeriod: { start: '2024-01-01', end: '2024-12-31' } }), record())).toBe('permit')
      expect(ruling(permit({ dataPeriod: { start: '2025' } }), record())).toBeNull()
      expect(ruling(permit({ dataPeriod: { start: '2024-05-01', end: '2024-05-31' } }), record({ authored: span('2024-04-20', '2024-05-20') }))).toBeNull()
    })

    it('denies records that overlap a denied dataPeriod at all', () => {
      expect(ruling(deny({ dataPeriod: { start: '2024-05-15' } }), record({ authored: span('2024-05-01', '2024-05-20') }))).toBe('deny')
      expect(ruling(deny({ dataPeriod: { end: '2023' } }), record())).toBeNull()
    })

    it('grants nothing for a record it cannot date, and still denies it', () => {
      expect(ruling(permit({ dataPeriod: { start: '2020' } }), record({ authored: null }))).toBeNull()
      expect(ruling(deny({ dataPeriod: { start: '2020' } }), record({ authored: null }))).toBe('deny')
    })

    it('matches data by the record itself, what it refers to, and who added it', () => {
      expect(ruling(permit(about('instance', 'Observation/o1')), record())).toBe('permit')
      expect(ruling(permit(about('instance', 'https://fhir.example/fhir/Observation/o1')), record())).toBe('permit')
      expect(ruling(permit(about('instance', 'Observation/o2')), record())).toBeNull()
      expect(ruling(permit(about('related', 'Encounter/e1')), record())).toBe('permit')
      expect(ruling(permit(about('related', 'Encounter/e2')), record())).toBeNull()
      expect(ruling(permit(about('authoredby', 'Practitioner/dr-2')), record())).toBe('permit')
      expect(ruling(permit(about('authoredby', 'Practitioner/dr-3')), record())).toBeNull()
      expect(ruling(deny(about('related', 'Encounter/e2')), record())).toBeNull()
    })

    it('fails closed on data it cannot tell: an unknown author, dependents, or a record on another server', () => {
      for (const narrowing of [about('authoredby', 'Practitioner/dr-2'), about('dependents', 'Observation/o1'), about('instance', 'https://elsewhere.example/Observation/o1')]) {
        expect(ruling(permit(narrowing), record({ author: null }))).toBeNull()
        expect(ruling(deny(narrowing), record({ author: null }))).toBe('deny')
      }
    })

    it('settles a permit with a dated exception record by record', () => {
      const exception = { type: 'permit' as const, actor: [toDoctor], provision: [{ type: 'deny' as const, dataPeriod: { end: '2020' } }] }
      expect(ruling(exception, record())).toBe('permit')
      expect(ruling(exception, record({ authored: span('2019-03-01') }))).toBe('deny')
    })
  })

  it('ignores consents that are not active', () => {
    expect(consentRuling(consent({ type: 'permit', actor: [toDoctor] }, { status: 'inactive' }), request(), NOW)).toBeNull()
  })

  it('denies on a Consent shape it does not evaluate', () => {
    expect(consentRuling(r5Consent({ provision: [{ actor: [{ reference: { reference: 'Practitioner/dr-1' } }] }] }), request(), NOW)).toBe('deny')
    expect(consentRuling(r5Consent({ decision: 'permit', provision: [{ actor: [{ reference: { reference: 'Practitioner/dr-1' } }] }] }), request(), NOW)).toBe('deny')
  })
})

describe('consentOperation', () => {
  it('counts searches and operations as reads, POST as adding and the rest as changing', () => {
    expect(consentOperation('GET', 'Observation')).toBe('read')
    expect(consentOperation('HEAD', 'Observation/o1')).toBe('read')
    expect(consentOperation('POST', 'Observation/_search')).toBe('read')
    expect(consentOperation('POST', 'Patient/p1/$everything')).toBe('read')
    expect(consentOperation('POST', 'Observation')).toBe('add')
    expect(consentOperation('PUT', 'Observation/o1')).toBe('change')
    expect(consentOperation('PATCH', 'Observation/o1')).toBe('change')
    expect(consentOperation('DELETE', 'Observation/o1')).toBe('change')
  })
})

describe('namesAnAuthor', () => {
  it('asks who added a record only when an active consent narrows a rule by author', () => {
    const byAuthor = consent(grantOf({ data: [{ meaning: 'authoredby', reference: { reference: 'Practitioner/dr-2' } }] }))
    expect(namesAnAuthor([byAuthor])).toBe(true)
    expect(namesAnAuthor([consent({ type: 'permit', actor: [toDoctor] })])).toBe(false)
    expect(namesAnAuthor([{ ...byAuthor, status: 'inactive' }])).toBe(false)
  })
})

describe('namesAnOrganization', () => {
  const server = 'https://fhir.example/fhir'
  const consent = (status: 'active' | 'inactive', reference: string) => ({
    resourceType: 'Consent' as const,
    status,
    scope: {},
    category: [],
    provision: { type: 'permit' as const, provision: [{ type: 'permit' as const, actor: [{ role: {}, reference: { reference } }] }] },
  })

  it('asks whom a requester acts for only when an active consent names an Organization other than the client', () => {
    expect(namesAnOrganization([consent('active', 'Organization/max-health')], server, 'provisioning')).toBe(true)
    expect(namesAnOrganization([consent('active', 'Organization/provisioning')], server, 'provisioning')).toBe(false)
    expect(namesAnOrganization([consent('active', 'Practitioner/dr-1')], server, 'provisioning')).toBe(false)
    expect(namesAnOrganization([consent('inactive', 'Organization/max-health')], server, 'provisioning')).toBe(false)
    expect(namesAnOrganization([], server, 'provisioning')).toBe(false)
  })
})
