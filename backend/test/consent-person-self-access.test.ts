// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Self-access: reading one's own record, directly or through the Patient a Person links to, needs
 * no Consent, whether the token names the user or only the proxy knows whom it was issued for.
 */

import { describe, it, expect, afterEach, mock } from 'bun:test'
import { tokenContextStore } from '../src/lib/token-context-store'

const personLinks: Record<string, string | undefined> = { 'member-1': 'Patient/patient-123' }

mock.module('../src/lib/consent/person-resolver', () => ({
  resolveFhirUserForClient: async (fhirUser: string, patientFacing: boolean | undefined) => {
    const id = fhirUser.match(/Person\/([^/]+)/)?.[1]
    return patientFacing && id ? personLinks[id] : undefined
  },
  checkIal: async () => ({ allowed: true }),
  getIalConfig: () => ({ enabled: false, cacheTtl: 0 }),
}))

const { checkConsent } = await import('../src/lib/consent/consent-service')

const config = {
  enabled: true,
  mode: 'enforce' as const,
  cacheTtl: 0,
  exemptClients: [],
  requiredForResourceTypes: [],
  exemptResourceTypes: ['CapabilityStatement', 'metadata'],
  appUrl: null,
  appClientId: null,
}

const ORIGINAL_FETCH = globalThis.fetch

function noConsents() {
  globalThis.fetch = Object.assign(
    async () => new Response(JSON.stringify({ resourceType: 'Bundle', entry: [] }), { status: 200 }),
    { preconnect: ORIGINAL_FETCH.preconnect },
  )
}

function token(patient: string) {
  return { sub: 'u', azp: 'patient-portal', fhirUser: 'Person/member-1', patient, scope: 'openid patient/*.rs' }
}

describe('self-access through a Person', () => {
  afterEach(() => { globalThis.fetch = ORIGINAL_FETCH })

  it('needs no Consent for the Patient the Person links to', async () => {
    noConsents()
    const result = await checkConsent(token('patient-123'), 'hapi', 'https://fhir.example.com', 'ImagingStudy', 'GET', 'Bearer t', config)
    expect(result.decision).toBe('permit')
    expect(result.reason).toContain('own record')
  })

  it('stays subject to consent for any other patient', async () => {
    noConsents()
    const result = await checkConsent(token('patient-999'), 'hapi', 'https://fhir.example.com', 'ImagingStudy', 'GET', 'Bearer t', config)
    expect(result.decision).toBe('deny')
  })
})

describe('self-access for a token issued without the fhirUser scope', () => {
  const CLIENT = 'smart_app_imaging'
  const READ = 'launch/patient patient/ImagingStudy.rs'
  let jtis = 0

  afterEach(() => { globalThis.fetch = ORIGINAL_FETCH })

  async function issued(stored: { fhirUser?: string; patient: string }, scope = READ) {
    const jti = `issued-${++jtis}`
    await tokenContextStore.set(jti, { ...stored, clientId: CLIENT, scope })
    return { sub: 'account-1', azp: CLIENT, jti, scope }
  }

  const read = async (payload: Record<string, unknown>, path = 'ImagingStudy') => {
    noConsents()
    return checkConsent(payload, 'hapi', 'https://fhir.example.com', path, 'GET', 'Bearer t', config)
  }

  it('recognises the patient it was issued for', async () => {
    const result = await read(await issued({ fhirUser: 'https://fhir.example.com/Patient/patient-123', patient: 'patient-123' }))
    expect(result.decision).toBe('permit')
    expect(result.reason).toContain('own record')
  })

  it('recognises a Person it was issued for through the Patient it links to', async () => {
    const result = await read(await issued({ fhirUser: 'Person/member-1', patient: 'patient-123' }))
    expect(result.decision).toBe('permit')
    expect(result.reason).toContain('own record')
  })

  it('stays subject to consent for a practitioner, another patient, or no known identity', async () => {
    expect((await read(await issued({ fhirUser: 'Practitioner/dr-1', patient: 'patient-123' }))).decision).toBe('deny')
    expect((await read(await issued({ fhirUser: 'Patient/patient-999', patient: 'patient-123' }))).decision).toBe('deny')
    expect((await read(await issued({ fhirUser: 'Person/member-1', patient: 'patient-999' }))).decision).toBe('deny')
    expect((await read(await issued({ patient: 'patient-123' }))).decision).toBe('deny')
  })

  it('leaves user and system tokens that name no identity subject to consent', async () => {
    expect((await read(await issued({ patient: 'patient-123' }, 'user/*.rs'), 'Patient/patient-123')).decision).toBe('deny')
    const system = { sub: 'svc', azp: 'backend-svc', scope: 'system/*.rs' }
    expect((await read(system, 'Patient/patient-123')).decision).toBe('deny')
  })

  it('never takes the identity stored for another client', async () => {
    const payload = await issued({ fhirUser: 'Patient/patient-123', patient: 'patient-123' })
    expect((await read({ ...payload, azp: 'other-app', patient: 'patient-123' })).decision).toBe('deny')
  })
})
