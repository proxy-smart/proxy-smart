// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Consent } from 'fhir/r4'
import type { PcfMapperSettings } from '../../src/lib/consent/pcf-mapper'
import type { ConsentKind } from '../../src/schemas/consent'
import { SHL_CONSENT_IDENTIFIER_SYSTEM } from '../../src/lib/consent/share-consent-terms'
import { action, actor, custodian, doctor, holder, resourceClass } from './consent-pcf-fixtures'

const OPTIN = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'OPTIN' }] }
const PRIVACY = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'patient-privacy' }] }
export const MAXHEALTH_CATEGORY_SYSTEM = 'https://maxhealth.tech/fhir/consent-category'
const ONBOARDING_CATEGORY = { system: MAXHEALTH_CATEGORY_SYSTEM, code: 'onboarding' }
const ESIGN_SYSTEM = 'https://maxhealth.tech/fhir/esign-document'
const TRUST_DOCUMENT_SYSTEM = 'https://maxhealth.tech/fhir/trust/document'
const REVOCATION_URL = 'https://maxhealth.tech/fhir/StructureDefinition/consent-revocation'

export const ONBOARDING_KIND: ConsentKind = {
  category: ONBOARDING_CATEGORY,
  policyUri: 'https://maxhealth.tech/privacy',
  sourceTitle: 'Privacy Policy',
  document: { identifierSystems: [ESIGN_SYSTEM, TRUST_DOCUMENT_SYSTEM], contentType: 'application/pdf' },
}

export const SETTINGS: PcfMapperSettings = {
  organization: { identifier: { system: 'urn:ietf:rfc:3986', value: 'https://proxy.example' }, display: 'Example Health' },
  sharePolicyUri: 'https://proxy.example/policy/sharing',
  privacyPolicyUri: 'https://proxy.example/policy/privacy',
  kinds: [ONBOARDING_KIND],
}

export const stored = (id: string, provision: Consent['provision'], extra: Partial<Consent> = {}): Consent => ({
  resourceType: 'Consent',
  id,
  meta: { versionId: '3' },
  status: 'active',
  scope: PRIVACY,
  category: [{ coding: [{ system: 'http://loinc.org', code: '57016-8', display: 'Privacy policy acknowledgment Document' }] }],
  patient: { reference: 'Patient/p1' },
  dateTime: '2026-12-21T10:00:00Z',
  performer: [{ reference: 'Patient/p1' }],
  policyRule: OPTIN,
  ...(provision ? { provision } : {}),
  ...extra,
})

export const storedGrant = stored('grant', {
  period: { start: '2026-12-21', end: '2027-12-21' },
  actor: [actor('PRCP', doctor)],
  action: [action('access')],
  class: [resourceClass('Observation')],
  provision: [{ type: 'permit' }],
})

export const storedShare = stored('share', {
  period: { start: '2026-12-21T10:00:00Z', end: '2027-01-21T10:00:00Z' },
  actor: [actor('IRCP', holder)],
  action: [action('access'), action('collect')],
  class: [resourceClass('ImagingStudy')],
  provision: [{ type: 'permit' }],
}, {
  identifier: [{ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: 'shl-1' }],
  category: [
    { coding: [{ system: 'http://loinc.org', code: '59284-0', display: 'Consent Document' }] },
    { coding: [{ system: MAXHEALTH_CATEGORY_SYSTEM, code: 'smart-health-link', display: 'SMART Health Link share' }] },
  ],
})

const onboardingProvision: Consent['provision'] = { period: { start: '2026-11-02T09:00:00Z' }, actor: [actor('CST', custodian)], provision: [{ type: 'permit' }] }

export const storedOnboarding = stored('onboarding', onboardingProvision, {
  identifier: [{ system: 'https://maxhealth.tech/fhir/onboarding-consent', value: '42' }, { system: ESIGN_SYSTEM, value: '7' }],
  category: [
    { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentcategorycodes', code: '59284-0' }] },
    { coding: [ONBOARDING_CATEGORY] },
  ],
  dateTime: '2026-11-02T09:00:00Z',
  organization: [custodian],
})

export const storedWithdrawnOnboarding = stored('onboarding-withdrawn', onboardingProvision, {
  status: 'inactive',
  identifier: [{ system: 'https://maxhealth.tech/fhir/onboarding-consent', value: '43' }],
  category: [{ coding: [{ system: 'http://loinc.org', code: '59284-0' }] }, { coding: [ONBOARDING_CATEGORY] }],
  dateTime: '2026-11-02T09:00:00Z',
  organization: [custodian],
  extension: [{ url: REVOCATION_URL, valueInstant: '2026-12-01T12:00:00Z' }],
})

export const storedAiStatement = stored('ai-processing', undefined, {
  category: [{ coding: [{ system: MAXHEALTH_CATEGORY_SYSTEM, code: 'ai-processing' }] }],
  policy: [{ uri: 'https://maxhealth.tech/ai-terms' }],
})

export const storedInstrument = stored('signed-instrument', { type: 'permit', period: { start: '2026-12-01' } }, {
  scope: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'research' }] },
})
