// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { chartProbes, consentAppReads, isExemptClient, withDemographics } from '../src/lib/consent/consent-app-access'
import { makeConsentConfig } from './helpers/consent'

const CONSENT_APP = 'consent-app'
const config = makeConsentConfig({ appClientId: CONSENT_APP, exemptClients: [CONSENT_APP, 'trusted-backend'] })

describe('the consent app\'s access to a patient who has not consented', () => {
  it('keeps an administrator\'s exemption for other clients and does not let it cover the consent app', () => {
    expect(isExemptClient(config, 'trusted-backend')).toBe(true)
    expect(isExemptClient(config, CONSENT_APP)).toBe(false)
    expect(isExemptClient(makeConsentConfig({ exemptClients: [CONSENT_APP] }), CONSENT_APP)).toBe(true)
  })

  it('answers the consent app\'s Patient reads and multi-type reads record by record, and nothing else and no other client', () => {
    expect(consentAppReads(config, CONSENT_APP, 'Patient')).toBe(true)
    expect(consentAppReads(config, CONSENT_APP, null)).toBe(true)
    for (const type of ['Observation', 'Condition', 'Task', 'Consent']) expect(consentAppReads(config, CONSENT_APP, type)).toBe(false)
    expect(consentAppReads(config, 'other-app', 'Patient')).toBe(false)
    expect(consentAppReads(makeConsentConfig(), CONSENT_APP, 'Patient')).toBe(false)
  })

  it('permits the Patient, reporting each one, and leaves every other record to the patient\'s consents', async () => {
    let reported = 0
    const decide = withDemographics(() => { reported++ })
    expect(await decide({ resourceType: 'Patient', id: 'b' }, '')).toBe('permit')
    expect(await decide({ resourceType: 'Observation', id: 'o' }, '')).toBe('deny')
    expect(reported).toBe(1)
    const perRecord = withDemographics(() => {}, async () => 'permit')
    expect(await perRecord({ resourceType: 'Observation', id: 'o' }, '')).toBe('permit')
  })

  it('names the search parameters that would probe the chart, for the consent app only', () => {
    expect(chartProbes(config, CONSENT_APP, ['name', '_has:Observation:subject:code', '_filter', '_count'])).toEqual(['_has:Observation:subject:code', '_filter'])
    expect(chartProbes(config, 'other-app', ['_has:Observation:subject:code'])).toEqual([])
  })
})
