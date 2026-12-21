// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { authoredSpan, consentRecordOf, relatedRecords } from '../src/lib/consent/consent-record'
import { periodSpan } from '../src/lib/consent/provision-rules'

const BASE = 'https://proxy.example/fhir'

describe('authoredSpan', () => {
  it('dates a record by the first authoring element its type has', () => {
    const observation = { resourceType: 'Observation', issued: '2024-05-10T08:00:00Z', effectiveDateTime: '2024-05-01' }
    expect(authoredSpan(observation)).toEqual(periodSpan({ start: '2024-05-10T08:00:00Z', end: '2024-05-10T08:00:00Z' }))
    expect(authoredSpan({ resourceType: 'Observation', effectiveDateTime: '2024-05-01' })).toEqual(periodSpan({ start: '2024-05-01', end: '2024-05-01' }))
    expect(authoredSpan({ resourceType: 'Encounter', period: { start: '2024-05-01', end: '2024-05-03' } })).toEqual(periodSpan({ start: '2024-05-01', end: '2024-05-03' }))
  })

  it('has no date for a type without one, an unset element, or one it cannot read', () => {
    expect(authoredSpan({ resourceType: 'Patient', birthDate: '1980-01-01' })).toBeNull()
    expect(authoredSpan({ resourceType: 'Condition' })).toBeNull()
    expect(authoredSpan({ resourceType: 'Condition', recordedDate: 'last spring' })).toBeNull()
    expect(authoredSpan({ resourceType: 'Encounter', period: {} })).toBeNull()
  })
})

describe('relatedRecords', () => {
  it('collects local references, absolute ones under the base included', () => {
    const record = {
      resourceType: 'Observation',
      subject: { reference: 'Patient/p1' },
      encounter: { reference: `${BASE}/Encounter/e1` },
      performer: [{ reference: 'https://elsewhere.example/fhir/Practitioner/x' }],
      hasMember: [{ reference: 'Observation/o2' }],
    }
    expect([...relatedRecords(record, BASE)].sort()).toEqual(['Encounter/e1', 'Observation/o2', 'Patient/p1'])
  })
})

describe('consentRecordOf', () => {
  it('looks up who added a record only when asked, and leaves a Person adder unknown', async () => {
    const record = { resourceType: 'Observation', id: 'o1', subject: { reference: 'Patient/p1' } }
    expect(await consentRecordOf(record, BASE, null)).toMatchObject({ reference: 'Observation/o1', author: null })
    expect(await consentRecordOf(record, BASE, async () => 'Practitioner/dr-2')).toMatchObject({ author: 'Practitioner/dr-2' })
    expect(await consentRecordOf(record, BASE, async () => 'Person/u1')).toMatchObject({ author: null })
    expect(await consentRecordOf({ resourceType: 'Observation' }, BASE, null)).toBeNull()
  })
})
