// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, test } from 'bun:test'
import { isFhirId, isPlainFhirPath, literalReferenceTarget, parseFhirReference, referenceTarget } from './fhir-reference'

const SERVER = 'https://fhir.example.org/r4'

describe('parseFhirReference', () => {
  test('reads a relative reference', () => {
    expect(parseFhirReference('Patient/123')).toEqual({ type: 'Patient', id: '123' })
  })

  test('reads an absolute reference with the server base it names', () => {
    expect(parseFhirReference(`${SERVER}/Observation/a.1-b`)).toEqual({ type: 'Observation', id: 'a.1-b', base: SERVER })
  })

  test('reads the version of a versioned reference', () => {
    expect(parseFhirReference('Condition/7/_history/3')).toEqual({ type: 'Condition', id: '7', version: '3' })
    expect(parseFhirReference(`${SERVER}/Condition/7/_history/3`)).toEqual({ type: 'Condition', id: '7', version: '3', base: SERVER })
  })

  test.each([
    ['a contained reference', '#med1'],
    ['a conditional reference', 'Patient?identifier=x|1'],
    ['a fragment on a literal', 'Patient/1#x'],
    ['a urn', 'urn:uuid:5f1b2c4e-0000-4000-8000-000000000000'],
    ['an id with a character FHIR forbids', 'Patient/1_2'],
    ['an id over 64 characters', `Patient/${'a'.repeat(65)}`],
    ['a dot segment as id', 'Patient/..'],
    ['a version with a character FHIR forbids', 'Patient/1/_history/v_1'],
    ['a lower-case type', 'patient/1'],
    ['a relative reference under a path', 'fhir/Patient/1'],
    ['a trailing slash', 'Patient/1/'],
    ['a bare type', 'Patient'],
    ['an empty string', ''],
  ])('refuses %s', (_case, reference) => {
    expect(parseFhirReference(reference)).toBeNull()
  })
})

describe('referenceTarget', () => {
  test('is the type and id, wherever the reference points', () => {
    expect(referenceTarget('https://other.example.org/fhir/Patient/9/_history/2')).toEqual({ type: 'Patient', id: '9' })
  })
})

describe('literalReferenceTarget', () => {
  test('a relative reference is local', () => {
    expect(literalReferenceTarget('Patient/1', SERVER)).toEqual({ type: 'Patient', id: '1', local: true })
  })

  test("an absolute reference on the server's own base is local", () => {
    expect(literalReferenceTarget(`${SERVER}/Patient/1/_history/4`, `${SERVER}/`)).toEqual({ type: 'Patient', id: '1', local: true })
  })

  test('an absolute reference on another server is not local', () => {
    expect(literalReferenceTarget('https://elsewhere.example.org/fhir/Patient/1', SERVER)).toEqual({ type: 'Patient', id: '1', local: false })
  })

  test("a reference under the server's base that is not Type/id names nothing", () => {
    expect(literalReferenceTarget(`${SERVER}/other/Patient/1`, SERVER)).toBeNull()
  })

  test('without a server, an absolute reference is never local', () => {
    expect(literalReferenceTarget(`${SERVER}/Patient/1`, '')).toEqual({ type: 'Patient', id: '1', local: false })
  })
})

describe('isFhirId and isPlainFhirPath', () => {
  test('a FHIR id is 1 to 64 letters, digits, dashes and dots, never only dots', () => {
    expect(isFhirId('a-1.B')).toBe(true)
    expect(isFhirId('.')).toBe(false)
    expect(isFhirId(undefined)).toBe(false)
  })

  test('a plain path has no encoded or dot segments', () => {
    expect(isPlainFhirPath('Patient/1/$everything')).toBe(true)
    expect(isPlainFhirPath('Patient/%2e%2e')).toBe(false)
    expect(isPlainFhirPath('Patient/../Observation')).toBe(false)
  })
})
