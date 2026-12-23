// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundleResources } from '../src/lib/fhir-bundle'
import { isFhirConsent } from '../src/lib/consent/types'
import { consentRuling, decidingConsent, isPcfProvision, isR4Consent, type ConsentRequest } from '../src/lib/consent/provision-rules'
import { actor, CASES, consent, doctor, FIXTURES, resourceClass, SERVER, type PcfFixture } from './helpers/consent-pcf-fixtures'

describe('a consent in the PCF shape', () => {
  it('permits through each grant and the custody consent, and through no share', () => {
    const permits = (pair: PcfFixture) => CASES.filter(({ request, now }) => consentRuling(pair.pcf, request, now) === 'permit').length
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
})

describe('the seeded Consents', () => {
  it('are in the PCF shape the proxy reads', () => {
    const bundle: unknown = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'scripts', 'seed', 'fhir-seed-bundle.json'), 'utf8'))
    const seeded = bundleResources(bundle, isFhirConsent)
    expect(seeded.length).toBeGreaterThan(0)
    expect(seeded.map((consent) => [consent.id, isR4Consent(consent) && consent.provision !== undefined && isPcfProvision(consent.provision)]))
      .toEqual(seeded.map((consent) => [consent.id, true]))
  })
})

describe('a consent not in the PCF shape', () => {
  const malformed = [
    consent('untyped', { actor: [actor('IRCP', doctor)], provision: [{ type: 'permit' }] }),
    consent('base-class', { type: 'permit', actor: [actor('IRCP', doctor)], class: [resourceClass('Observation')] }),
    consent('custodian-base', { type: 'permit', actor: [actor('CST', doctor)] }),
    consent('untyped-exception', { type: 'deny', actor: [actor('IRCP', doctor)], provision: [{ class: [resourceClass('Observation')] }] }),
  ]

  it.each(malformed.map((stored) => [stored.id, stored] as const))('%s denies every request while active', (_id, stored) => {
    for (const { request, now } of CASES) expect(consentRuling(stored, request, now)).toBe('deny')
    for (const { request, now } of CASES) expect(consentRuling({ ...stored, status: 'inactive' }, request, now)).toBeNull()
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
