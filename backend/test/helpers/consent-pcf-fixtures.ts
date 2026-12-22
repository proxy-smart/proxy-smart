// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { CodeableConcept, Coding, Consent, ConsentProvision, ConsentProvisionActor, Period, Reference } from 'fhir/r4'
import type { ConsentOperation, ConsentRequest } from '../../src/lib/consent/provision-rules'

const ROLE_SYSTEM = 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType'
const ACTION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/consentaction'
export const SERVER = 'https://fhir.example/fhir'

export const actor = (role: string, reference: Reference): ConsentProvisionActor => ({ role: { coding: [{ system: ROLE_SYSTEM, code: role }] }, reference })
export const action = (code: string): CodeableConcept => ({ coding: [{ system: ACTION_SYSTEM, code }] })
export const resourceClass = (code: string): Coding => ({ system: 'http://hl7.org/fhir/resource-types', code })
export const consent = (id: string, provision: ConsentProvision): Consent => ({
  resourceType: 'Consent', id, status: 'active', scope: { coding: [{ code: 'patient-privacy' }] }, category: [{ coding: [{ code: '59284-0' }] }], provision,
})

export const doctor = { reference: 'Practitioner/dr-1', display: 'Dr Example' }
export const custodian = { reference: 'Organization/max-health' }
export const holder = { display: 'Dr Example, any holder of the share link' }
const year: Period = { start: '2026-12-21', end: '2027-12-21' }
const month: Period = { start: '2026-12-21T22:54:25.511Z', end: '2027-01-21T00:00:00.000Z' }

export interface ShapePair {
  name: string
  legacy: Consent
  pcf: Consent
}

export const FIXTURES: readonly ShapePair[] = [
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

export interface Case {
  request: ConsentRequest
  now: number
}

export const CASES: readonly Case[] = REQUESTERS.flatMap((requester) => RESOURCE_TYPES.flatMap((resourceType) => OPERATIONS.flatMap((operation) =>
  INSTANTS.map((now) => ({
    now,
    request: { clientId: 'viewer', fhirUser: null, practitioner: null, organizations: new Set<string>(), resourceType, operation, serverUrl: SERVER, ...requester },
  })))))
