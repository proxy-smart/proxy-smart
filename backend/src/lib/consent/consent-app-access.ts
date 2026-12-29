// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Without a patient's consent the consent app reaches only what finding the patient needs: their demographics.

import type { ConsentConfig, ConsentDecision } from './types'
import { isRecord } from '../type-guards'

/** Search parameters that would let a demographics search test the chart behind it. */
const CHART_PROBES = ['_has', '_filter', '_query', '_list']

export function isConsentApp(config: ConsentConfig, clientId: string): boolean {
  return !!config.appClientId && config.appClientId === clientId
}

/** An exemption an administrator chose for a client; the consent app is held to its own rule instead. */
export function isExemptClient(config: ConsentConfig, clientId: string): boolean {
  return config.exemptClients.includes(clientId) && !isConsentApp(config, clientId)
}

/** Whether a consent app read is answered record by record, so the patient's demographics stay in. */
export function consentAppReads(config: ConsentConfig, clientId: string, resourceType: string | null): boolean {
  return isConsentApp(config, clientId) && (resourceType === null || resourceType === 'Patient')
}

export const DEMOGRAPHICS_REASON = 'The consent app reads the patient\'s demographics to find them, which needs no consent'

/** Settles each record of a read: a Patient is permitted, and reported to `permitted`; the rest as the patient's consents decide them. */
export function withDemographics(
  permitted: () => void,
  consentDecision?: (resource: unknown, base: string) => Promise<ConsentDecision>,
): (resource: unknown, base: string) => Promise<ConsentDecision> {
  return async (resource, base) => {
    if (isRecord(resource) && resource.resourceType === 'Patient') {
      permitted()
      return 'permit'
    }
    return consentDecision ? consentDecision(resource, base) : 'deny'
  }
}

/** The search parameters of a consent app read that would probe the chart behind the demographics it may list. */
export function chartProbes(config: ConsentConfig, clientId: string, paramNames: readonly string[]): string[] {
  if (!isConsentApp(config, clientId)) return []
  return paramNames.filter((name) => CHART_PROBES.some((probe) => name === probe || name.startsWith(`${probe}:`)))
}
