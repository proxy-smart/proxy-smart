// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import type { Consent } from 'fhir/r4'
import { decisionDrift, mapToPcf, planPcfMapping, validateMappedConsent, type ConsentValidator } from '../src/lib/consent/pcf-mapper'
import { consentRuling, decidingConsent, isPcfProvision, ruleTreeRuling, strongestRuling } from '../src/lib/consent/provision-rules'
import { SHL_CONSENT_CATEGORY } from '../src/lib/consent/share-consent-terms'
import { action, actor, CASES, consent, custodian, doctor, FIXTURES, resourceClass, SERVER } from './helpers/consent-pcf-fixtures'
import {
  MAXHEALTH_CATEGORY_SYSTEM,
  ONBOARDING_KIND,
  SETTINGS,
  stored,
  storedAiStatement,
  storedGrant,
  storedInstrument,
  storedOnboarding,
  storedShare,
  storedWithdrawnOnboarding,
} from './helpers/consent-stored-fixtures'

const IRCP = { system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'IRCP', display: 'information recipient' }
const accepts: ConsentValidator = async () => []
const STORED = [storedGrant, storedShare, storedOnboarding, storedWithdrawnOnboarding]

function mapped(old: Consent): Consent {
  const mapping = mapToPcf(old, SETTINGS)
  if (mapping.kind !== 'rewrite') throw new Error(`${old.id} was not mapped: ${mapping.kind}`)
  return mapping.consent
}

describe('mapping a stored Consent to the PCF shape', () => {
  it.each(FIXTURES.map((pair) => [pair.name, pair] as const))('%s decides as its stored rules read, for every request', (_name, { legacy }) => {
    const after = mapped(legacy)
    expect(after.provision && isPcfProvision(after.provision)).toBe(true)
    for (const { request, now } of CASES) {
      expect({ request, now, ruling: consentRuling(after, request, now) }).toEqual({ request, now, ruling: ruleTreeRuling(legacy, request, now) })
    }
  })

  it('decides alike for every pair of consents a patient holds, mapped or not', () => {
    for (const first of FIXTURES) {
      for (const second of FIXTURES) {
        const [firstAfter, secondAfter] = [mapped(first.legacy), mapped(second.legacy)]
        for (const { request, now } of CASES) {
          const before = strongestRuling([ruleTreeRuling(first.legacy, request, now), ruleTreeRuling(second.legacy, request, now)])
          const after = decidingConsent([firstAfter, secondAfter], request, now)?.ruling ?? null
          expect({ pair: [first.name, second.name], request, now, after }).toEqual({ pair: [first.name, second.name], request, now, after: before })
        }
      }
    }
  })

  it('leaves a provision already in the PCF shape as it is', () => {
    for (const { pcf } of FIXTURES) {
      const mapping = mapToPcf(pcf, SETTINGS)
      expect(mapping.kind === 'rewrite' ? mapping.consent.provision : pcf.provision).toEqual(pcf.provision)
    }
  })

  it('writes a grant as a base deny to its recipient with the grant as the exception', () => {
    expect(mapped(storedGrant).provision).toEqual({
      type: 'deny',
      period: { start: '2026-12-21', end: '2027-12-21' },
      actor: [{ ...actor('PRCP', doctor), role: { coding: [IRCP] } }],
      provision: [{ type: 'permit', action: [action('access')], class: [resourceClass('Observation')], period: { start: '2026-12-21', end: '2027-12-21' } }],
    })
  })

  it('maps an onboarding Consent onto the custodian, keeping what identifies and dates it', () => {
    const after = mapped(storedOnboarding)
    expect(after).toEqual({
      ...storedOnboarding,
      policyRule: undefined,
      provision: {
        type: 'permit',
        period: { start: '2026-11-02T09:00:00Z' },
        actor: [{ ...actor('CST', custodian), role: { coding: [IRCP] } }],
        provision: [{ type: 'permit', actor: [actor('CST', custodian)] }],
      },
      sourceAttachment: { contentType: 'application/pdf', title: 'Privacy Policy', creation: '2026-11-02T09:00:00Z' },
      policy: [{ uri: ONBOARDING_KIND.policyUri }],
    })
    expect('policyRule' in after).toBe(false)
    expect(after.category).toEqual(storedOnboarding.category)
  })

  it('keeps a withdrawn onboarding Consent withdrawn, with its revocation instant', () => {
    const after = mapped(storedWithdrawnOnboarding)
    expect(after.status).toBe('inactive')
    expect(after.extension).toEqual(storedWithdrawnOnboarding.extension)
    expect(after.sourceAttachment).toEqual({ title: 'Privacy Policy', creation: '2026-11-02T09:00:00Z' })
    expect(after.provision?.provision).toEqual([{ type: 'permit', actor: [actor('CST', custodian)] }])
  })

  it('moves only the share marker to the Proxy Smart category and fills the share terms', () => {
    const after = mapped(storedShare)
    expect(after.category).toEqual([storedShare.category?.[0], { coding: [SHL_CONSENT_CATEGORY] }])
    expect(after.organization).toEqual([SETTINGS.organization])
    expect(after.sourceAttachment).toEqual({ title: SHL_CONSENT_CATEGORY.display, creation: storedShare.dateTime })
    expect(after.policy).toEqual([{ uri: SETTINGS.sharePolicyUri }])
    expect(mapped(storedOnboarding).category?.[1]?.coding).toEqual([{ system: MAXHEALTH_CATEGORY_SYSTEM, code: 'onboarding' }])
  })

  it('gives a grant that names no policy the privacy policy', () => {
    expect(mapped(storedGrant).policy).toEqual([{ uri: SETTINGS.privacyPolicyUri }])
  })

  it('keeps what the Consent already states', () => {
    const own = stored('own', storedGrant.provision, {
      organization: [{ reference: 'Organization/clinic' }],
      sourceReference: { reference: 'DocumentReference/signed' },
      policy: [{ uri: 'https://clinic.example/privacy' }],
    })
    const { policyRule: _rule, ...withoutRule } = own
    expect({ ...mapped(own), provision: undefined }).toEqual({ ...withoutRule, provision: undefined })
  })

  it('is idempotent: a mapped Consent is left as it is', async () => {
    for (const old of STORED) {
      expect(mapToPcf(mapped(old), SETTINGS)).toEqual({ kind: 'current' })
      expect((await planPcfMapping(mapped(old), SETTINGS, accepts)).outcome).toBe('current')
    }
  })

  it('leaves alone a Consent outside the PCF profile or without a provision', () => {
    expect(mapToPcf(storedAiStatement, SETTINGS).kind).toBe('ignored')
    expect(mapToPcf(storedInstrument, SETTINGS).kind).toBe('ignored')
  })

  it('reports a Consent that has no PCF form deciding alike', () => {
    const cases: Consent[] = [
      consent('no-actor', { action: [action('access')], provision: [{ type: 'permit' }] }),
      consent('no-decision', { actor: [actor('PRCP', doctor)], action: [action('access')] }),
      consent('narrowed-deny', { type: 'deny', actor: [actor('PRCP', doctor)], class: [resourceClass('Condition')] }),
      consent('nested-deny', { actor: [actor('PRCP', doctor)], class: [resourceClass('Condition')], provision: [{ type: 'deny' }] }),
      consent('clash', { actor: [actor('PRCP', doctor)], class: [resourceClass('Condition')], provision: [{ type: 'permit', class: [resourceClass('Observation')] }] }),
    ]
    expect(cases.map((old) => mapToPcf(old, SETTINGS).kind)).toEqual(cases.map(() => 'unsupported'))
  })

  it('finds no drift in any mapping, and names the request a widened one would decide differently', () => {
    for (const old of [...FIXTURES.map((pair) => pair.legacy), ...STORED]) {
      expect({ id: old.id, drift: decisionDrift(old, mapped(old), SERVER) }).toEqual({ id: old.id, drift: null })
    }
    const after = mapped(storedGrant)
    const widened: Consent = { ...after, provision: { ...after.provision, provision: [{ type: 'permit', action: [action('access')] }] } }
    expect(decisionDrift(storedGrant, widened, SERVER)).toMatchObject({ request: { fhirUser: 'Practitioner/dr-1', resourceType: null }, was: 'per-record', is: 'permit' })
  })

  it('refuses a mapping the profile rejects', async () => {
    const plan = await planPcfMapping(stored('patientless', storedGrant.provision, { patient: undefined }), SETTINGS)
    expect(plan.outcome).toBe('refused')
    expect(plan.problems.length).toBeGreaterThan(0)
    expect(plan.mapped).toBeUndefined()
  })

  it('passes the Consent IG profiles for every mapped grant, share and onboarding Consent', async () => {
    for (const old of STORED) {
      expect({ id: old.id, errors: await validateMappedConsent(mapped(old)) }).toEqual({ id: old.id, errors: [] })
    }
  })
})
