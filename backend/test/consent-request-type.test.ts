// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { Consent } from 'fhir/r4'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'
import { makeConsentConfig } from './helpers/consent'
import { mockKcAdminFactory } from './helpers/keycloak-admin'
import { actor, resourceClass } from './helpers/consent-pcf-fixtures'

mockKcAdminFactory(async () => null)

const { checkConsent } = await import('../src/lib/consent/consent-service')
const { consentCache } = await import('../src/lib/consent/consent-cache')
const { requestResourceType } = await import('../src/lib/fhir-request-type')

const BASE = 'http://fhir.test/fhir'
const CONFIG = makeConsentConfig()
const originalFetch = globalThis.fetch

const wholeRecordButObservations: Consent = {
  resourceType: 'Consent',
  id: 'grant-1',
  status: 'active',
  scope: { coding: [{ code: 'patient-privacy' }] },
  category: [{ coding: [{ code: '59284-0' }] }],
  patient: { reference: 'Patient/p1' },
  provision: {
    type: 'permit',
    actor: [actor('IRCP', { reference: 'Practitioner/dr-1' })],
    provision: [{ type: 'deny', class: [resourceClass('Observation')] }],
  },
}

async function decide(path: string, paramNames: string[] = []) {
  const token = { sub: 'kc-dr-1', azp: 'viewer', scope: 'user/*.rs', patient: 'p1', fhirUser: 'Practitioner/dr-1' }
  return checkConsent(token, 'test', BASE, path, 'GET', 'Bearer t', CONFIG, paramNames)
}

describe('the resource type a request is decided on', () => {
  it('is the type a compartment search returns, not the compartment', () => {
    expect(requestResourceType('Patient/p1/Observation', 'GET')).toBe('Observation')
    expect(requestResourceType('Observation', 'GET')).toBe('Observation')
  })

  it('is none for an operation or a search that includes other types', () => {
    expect(requestResourceType('Patient/p1/$everything', 'GET')).toBeNull()
    expect(requestResourceType('Patient', 'GET', ['_id', '_revinclude'])).toBeNull()
    expect(requestResourceType('Encounter', 'GET', ['_include:iterate'])).toBeNull()
  })
})

describe('a grant that excludes one type', () => {
  beforeEach(() => {
    consentCache.clear()
    globalThis.fetch = fakeFetch((url) => url.startsWith(`${BASE}/Consent?`)
      ? jsonResponse({ resourceType: 'Bundle', entry: [{ resource: wholeRecordButObservations }] })
      : jsonResponse({}, 404))
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    consentCache.clear()
  })

  it.serial('refuses the excluded type however the path names it', async () => {
    expect((await decide('Observation')).decision).toBe('deny')
    expect((await decide('Patient/p1/Observation')).decision).toBe('deny')
    expect((await decide('Condition')).decision).toBe('permit')
  })

  it.serial('settles a read of several types record by record', async () => {
    for (const [path, params] of [['Patient/p1/$everything', []], ['Patient', ['_id', '_revinclude']]] as const) {
      const result = await decide(path, [...params])
      expect(result.decision).toBe('deny')
      expect(result.perRecord).toBe(true)
    }
  })
})
