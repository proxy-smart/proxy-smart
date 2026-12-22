// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { NamingSystemRegistry } from '@proxy-smart/consent-fhir'
import type { CodeableConcept, Coding, Identifier, Reference } from 'fhir/r4'
import { deploymentIdentity } from '@/lib/capability-identity'
import { getRuntimeBrandConfig, getRuntimeConsentConfig } from '@/lib/runtime-config'

export const SHL_CONSENT_IDENTIFIER_SYSTEM = NamingSystemRegistry.MaxHealthShlSession.MaxHealthShlSessionSystem

export const SHL_CONSENT_CATEGORY: Readonly<{ system: string; code: string; display: string }> = {
  system: 'https://proxy-smart.com/fhir/CodeSystem/consent-category',
  code: 'smart-health-link',
  display: 'SMART Health Link share',
}

export function isShareCategoryCoding(coding: Coding): boolean {
  return coding.system === SHL_CONSENT_CATEGORY.system && coding.code === SHL_CONSENT_CATEGORY.code
}

export interface ShareMarked {
  category?: CodeableConcept[]
  identifier?: Identifier[]
}

export function isShareConsent(consent: ShareMarked): boolean {
  return (consent.category ?? []).some((concept) => (concept.coding ?? []).some(isShareCategoryCoding))
    || (consent.identifier ?? []).some((identifier) => identifier.system === SHL_CONSENT_IDENTIFIER_SYSTEM)
}

export interface ShareConsentIssuer {
  organization: Reference
  policyUri: string
}

export function shareConsentIssuer(): ShareConsentIssuer {
  return { organization: deploymentIdentity(getRuntimeBrandConfig()).custodian, policyUri: getRuntimeConsentConfig().sharePolicyUri }
}
