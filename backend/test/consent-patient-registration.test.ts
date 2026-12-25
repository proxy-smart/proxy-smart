// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'

const { admin } = fakeKcAdmin({
  clients: [
    { id: 'kc-registrar', clientId: 'registrar', serviceAccountsEnabled: true, attributes: { registers_patients: 'true' } },
    { id: 'kc-plain', clientId: 'plain-service', serviceAccountsEnabled: true, attributes: {} },
  ],
})
admin.clients.getServiceAccountUser = async (query) => ({ id: `sa-${query?.id}` })
admin.organizations.memberOrganizations = async () => []

mockKcAdminFactory(async () => admin)

const { enforceWriteConsent } = await import('../src/lib/consent/consent-screen')
const { consentCache } = await import('../src/lib/consent/consent-cache')

const originalFetch = globalThis.fetch
const STATUSES = ['active', 'inactive', 'rejected', 'entered-in-error']

/** A patient named after a status has one Consent in it; `new` has none, and the full lookup for `unreadable` fails. */
function consentSearch(url: string): Response {
  const params = new URL(url).searchParams
  const asked = (params.get('patient') ?? '').split(',').map((reference) => reference.replace('Patient/', ''))
  const wanted = params.get('status')
  if (!wanted && asked.includes('unreadable')) return new Response('down', { status: 503 })
  const entry = asked.filter((patient) => STATUSES.includes(patient) && (!wanted || wanted === patient))
    .map((status) => ({ resource: { resourceType: 'Consent', id: `c-${status}`, status, patient: { reference: `Patient/${status}` } } }))
  return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry }, 200, 'application/fhir+json')
}

function write(method: string, resourcePath: string, { azp = 'registrar', sub = 'sa-kc-registrar', patients = ['new'] } = {}) {
  return enforceWriteConsent({
    tokenPayload: { sub, azp, scope: 'system/Person.cu system/Patient.cu system/Consent.crus system/Observation.cruds' },
    serverName: 'hapi', serverUrl: 'http://fhir.test/fhir', referenceBase: 'http://proxy.test/hapi/R4', authHeader: 'Bearer t', resourcePath, method,
  }, async () => patients)
}

const DENIED = { allowed: false, status: 403, error: 'consent_denied' }

describe('an app that registers new patients', () => {
  beforeAll(() => {
    process.env.CONSENT_ENABLED = 'true'
    process.env.CONSENT_MODE = 'enforce'
    consentCache.clear()
    globalThis.fetch = fakeFetch(consentSearch)
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
    delete process.env.CONSENT_ENABLED
    delete process.env.CONSENT_MODE
  })

  it('links a patient with no consent to their Person and records the first consent', async () => {
    for (const [method, path] of [['PUT', 'Person/p1'], ['POST', 'Person'], ['POST', 'Consent']]) {
      expect(await write(method, path)).toEqual({ allowed: true })
    }
  })

  it('writes nothing else into the record', async () => {
    for (const [method, path] of [
      ['POST', 'Observation'], ['PUT', 'Patient/new'], ['PUT', 'Consent/c1'], ['PATCH', 'Consent/c1'], ['DELETE', 'Consent/c1'],
      ['PATCH', 'Person/p1'], ['DELETE', 'Person/p1'], ['PUT', 'Person'],
    ]) {
      expect(await write(method, path), `${method} ${path}`).toMatchObject(DENIED)
    }
  })

  it.each(STATUSES)('leaves a patient whose consent is %s to the usual rules', async (status) => {
    expect(await write('POST', 'Consent', { patients: [status] })).toMatchObject(DENIED)
    expect(await write('PUT', 'Person/p1', { patients: ['new', status] })).toMatchObject(DENIED)
  })

  it('is refused without the setting, and for a user signed in through the app', async () => {
    expect(await write('POST', 'Consent', { azp: 'plain-service', sub: 'sa-kc-plain' })).toMatchObject(DENIED)
    expect(await write('POST', 'Consent', { sub: 'someone' })).toMatchObject(DENIED)
  })

  it('is refused while the patient\'s consents cannot be read', async () => {
    expect(await write('POST', 'Consent', { patients: ['unreadable'] })).toMatchObject({ allowed: false, status: 502 })
  })
})
