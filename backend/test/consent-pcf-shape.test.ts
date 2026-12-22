// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { consentRuling, decidingConsent, type ConsentRequest } from '../src/lib/consent/provision-rules'
import { actor, CASES, consent, doctor, FIXTURES, resourceClass, SERVER, type ShapePair } from './helpers/consent-pcf-fixtures'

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
