// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { validateMaxHealthShareConsent } from '@proxy-smart/consent-fhir'
import { buildShareConsent } from '../src/lib/consent/shl-consent'
import { isShareConsent, shareConsentIssuer, SHL_CONSENT_CATEGORY, SHL_CONSENT_IDENTIFIER_SYSTEM } from '../src/lib/consent/share-consent-terms'
import { buildShlAccessAuditEvent } from '../src/lib/consent/shl-audit'
import type { ShlSession } from '../src/lib/shl/session-store'
import { DEFAULT_SHARE_POLICY_URI } from '../src/lib/consent/types'

const permitOf = (consent: ReturnType<typeof buildShareConsent>) => consent.provision?.provision?.[0]
const actionCodes = (consent: ReturnType<typeof buildShareConsent>) =>
  permitOf(consent)?.action?.flatMap((a) => a.coding?.map((c) => c.code) ?? []) ?? []

function makeSession(overrides: Partial<ShlSession> = {}): ShlSession {
  return {
    shl: { url: 'https://example.test/shl', key: 'k', label: 'Dr. Smith' },
    jwe: 'jwe',
    sessionToken: 'tok',
    patientId: 'patient-123',
    fhirServerUrl: 'https://fhir.test/fhir',
    expiresAt: Date.now() + 60 * 60 * 1000,
    verifiedOnly: false,
    accessCount: 0,
    ...overrides,
  }
}

describe('buildShareConsent', () => {
  it('records a read-only share as access alone', () => {
    expect(actionCodes(buildShareConsent('shl-read', makeSession()))).toEqual(['access'])
  })

  it('records a write-enabled share as access AND collect', () => {
    expect(actionCodes(buildShareConsent('shl-write', makeSession({ writeScope: { dicom: true } })))).toEqual(['access', 'collect'])
  })

  it('names the intended recipient while still saying it is a bearer link', () => {
    const consent = buildShareConsent('shl-named', makeSession({ recipientName: 'Dr. Müller' }))
    const display = consent.provision?.actor?.[0]?.reference?.display ?? ''
    expect(display).toContain('Dr. Müller')
    expect(display).toContain('holder of the share link')
  })

  it('produces a profile-valid, active Consent in the PCF shape, tied to the SHL id', async () => {
    const consent = buildShareConsent('shl-abc', makeSession())

    expect(consent.resourceType).toBe('Consent')
    expect(consent.status).toBe('active')
    expect(consent.provision?.type).toBe('deny')
    expect(consent.provision?.action).toBeUndefined()
    expect(consent.provision?.class).toBeUndefined()
    expect(consent.provision?.provision?.map((rule) => rule.type)).toEqual(['permit'])
    expect(consent.identifier?.[0]).toEqual({ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: 'shl-abc' })
    expect(consent.patient?.reference).toBe('Patient/patient-123')
    expect(consent.provision?.period?.end).toBeString()
    expect(consent.policyRule).toBeUndefined()

    const { errors } = await validateMaxHealthShareConsent(consent)
    expect(errors).toEqual([])
  })

  it('passes the share profile for every kind of share', async () => {
    const sessions = [
      makeSession({ writeScope: { dicom: true }, studyInstanceUID: '1.2.3' }),
      makeSession({ shl: { url: 'u', key: 'k' }, recipientName: 'Dr. Müller' }),
    ]
    for (const session of sessions) {
      expect((await validateMaxHealthShareConsent(buildShareConsent('shl-kind', session))).errors).toEqual([])
    }
  })

  it('names the deployment organization and the share policy from the existing config', () => {
    const issuer = shareConsentIssuer()
    expect(issuer.policyUri).toBe(DEFAULT_SHARE_POLICY_URI)
    expect(issuer.organization.identifier?.value).toBeString()
    expect(issuer.organization.display).toBeString()
    const consent = buildShareConsent('shl-org', makeSession(), { organization: { display: 'Example Clinic' }, policyUri: 'https://example.test/policy' })
    expect(consent.organization).toEqual([{ display: 'Example Clinic' }])
    expect(consent.policy).toEqual([{ uri: 'https://example.test/policy' }])
  })

  it('titles its source with the share label, or as a share when it has none', () => {
    expect(buildShareConsent('shl-src', makeSession()).sourceAttachment?.title).toBe('Dr. Smith')
    expect(buildShareConsent('shl-src', makeSession({ shl: { url: 'u', key: 'k' } })).sourceAttachment?.title).toBe('SMART Health Link share')
  })

  it('maps period.end to the SHL expiry, on the base rule and its permit', () => {
    const expiresAt = Date.parse('2030-01-01T00:00:00.000Z')
    const consent = buildShareConsent('shl-x', makeSession({ expiresAt }))
    expect(consent.provision?.period?.end).toBe(new Date(expiresAt).toISOString())
    expect(permitOf(consent)?.period?.end).toBe(new Date(expiresAt).toISOString())
  })

  it('scopes the permit to ImagingStudy for a study-scoped share', () => {
    const consent = buildShareConsent('shl-study', makeSession({ studyInstanceUID: '1.2.3' }))
    expect(permitOf(consent)?.class?.map((c) => c.code)).toEqual(['ImagingStudy'])
  })

  it('omits provision.class for a whole-patient share (no fabricated type list)', () => {
    const consent = buildShareConsent(
      'shl-whole',
      makeSession({ shareScope: { excludedTypes: ['Condition'], excludedIds: [], excludedObservationCategories: [] } }),
    )
    expect(permitOf(consent)?.class).toBeUndefined()
  })

  it('carries no named recipient — actor is the anonymous link-holder grantee', () => {
    const consent = buildShareConsent('shl-anon', makeSession({ shl: { url: 'u', key: 'k' } }))
    const actor = consent.provision?.actor?.[0]
    expect(actor?.role?.coding?.[0]?.code).toBe('IRCP')
    expect(actor?.reference?.reference).toBeUndefined()
    expect(actor?.reference?.display).toBe('Any holder of the share link')
  })

  it('categorises the share with LOINC 59284-0, not consentcategorycodes', () => {
    const consent = buildShareConsent('shl-loinc', makeSession())
    const codings = consent.category?.flatMap((c) => c.coding ?? []) ?? []
    expect(codings).toContainEqual({ system: 'http://loinc.org', code: '59284-0', display: 'Consent Document' })
    expect(codings.some((c) => c.system === 'http://terminology.hl7.org/CodeSystem/consentcategorycodes')).toBe(false)
  })

  it('pins the identifier system revocation matches on', () => {
    expect(SHL_CONSENT_IDENTIFIER_SYSTEM).toBe('https://maxhealth.tech/fhir/shl-session')
  })

  it('tags the consent as a SMART Health Link share under the Proxy Smart category only', () => {
    const consent = buildShareConsent('shl-cat', makeSession())
    const codings = consent.category?.flatMap((c) => c.coding ?? []) ?? []
    expect(codings).toContainEqual(SHL_CONSENT_CATEGORY)
    expect(codings.filter((c) => c.code === SHL_CONSENT_CATEGORY.code)).toEqual([SHL_CONSENT_CATEGORY])
  })
})

/** Revocation matches the identifier system exactly, so these hold the wire values to the IG. */
describe('share consent conforms to the IG terminology', () => {

  it('rejects a drifted identifier system', async () => {
    const consent = buildShareConsent('shl-abc', makeSession())
    consent.identifier = [{ system: 'https://wrong.example/shl-session', value: 'shl-abc' }]

    const { errors } = await validateMaxHealthShareConsent(consent)
    expect(errors.join(' ')).toContain('identifier:shlSession')
  })

  it('rejects a share that is missing the share-marker category', async () => {
    const consent = buildShareConsent('shl-abc', makeSession())
    // Only the ordinary consent category — no SHL marker.
    consent.category = [{ coding: [{ system: 'http://loinc.org', code: '57016-8' }] }]

    const { errors } = await validateMaxHealthShareConsent(consent)
    expect(errors.join(' ')).toContain('category:shareMarker')
  })
})

describe('the share marker', () => {
  const marked = (system: string) => ({ category: [{ coding: [{ system, code: SHL_CONSENT_CATEGORY.code }] }] })

  it('is recognised under the Proxy Smart canonical only', () => {
    expect(isShareConsent(marked(SHL_CONSENT_CATEGORY.system))).toBe(true)
    expect(isShareConsent(marked('https://maxhealth.tech/fhir/consent-category'))).toBe(false)
    expect(isShareConsent({ category: [{ coding: [{ system: SHL_CONSENT_CATEGORY.system, code: 'onboarding' }] }] })).toBe(false)
  })

  it('is recognised by the SHL session identifier alone', () => {
    expect(isShareConsent({ identifier: [{ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: 'shl-x' }] })).toBe(true)
  })
})

describe('buildShlAccessAuditEvent', () => {
  it('records a read access attributing the recipient and the SHL entity', () => {
    const audit = buildShlAccessAuditEvent({
      shlId: 'shl-a',
      session: makeSession(),
      recipient: 'Dr. Jones',
      ipAddress: '203.0.113.5',
    })
    expect(audit.resourceType).toBe('AuditEvent')
    expect(audit.action).toBe('R')
    expect(audit.agent[0]?.who?.display).toBe('Dr. Jones')
    expect(audit.agent[0]?.network?.address).toBe('203.0.113.5')
    const shlEntity = audit.entity?.find((e) => e.what?.identifier?.value === 'shl-a')
    expect(shlEntity).toBeDefined()
  })

  it('falls back to an anonymous recipient when none is supplied', () => {
    const audit = buildShlAccessAuditEvent({ shlId: 'shl-b', session: makeSession() })
    expect(audit.agent[0]?.who?.display).toBe('Anonymous share-link recipient')
  })
})
