// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { configureClientScopes, vetRegistration } from '../src/routes/auth/client-provisioning'
import { getClientRegistrationSettings } from '../src/routes/admin/client-registration-settings'
import type { ClientRegistrationRequestType } from '../src/schemas'
import { fakeKcAdmin } from './helpers/keycloak-admin'
import { BASE_TEST_ENV, useSuiteEnv } from './helpers/test-env'

useSuiteEnv(BASE_TEST_ENV)

const publicApp = (scope: string): ClientRegistrationRequestType => ({
  client_name: 'Imaging viewer',
  redirect_uris: ['https://viewer.example.com/callback'],
  grant_types: ['authorization_code'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  scope,
})

async function grantedScopes(scope: string, realmAttributes: Record<string, string> = {}): Promise<string[]> {
  const settings = await getClientRegistrationSettings(fakeKcAdmin({ realmAttributes }).admin)
  const vetting = await vetRegistration(publicApp(scope), settings, 'smart_app_test')
  if (!vetting.ok) throw new Error(vetting.error_description)
  return vetting.grantedScope?.split(' ') ?? []
}

describe('registration grants scopes an allowed wildcard covers', () => {
  it('grants a resource scope under patient/*.rs', async () => {
    expect(await grantedScopes('launch/patient patient/ImagingStudy.rs')).toEqual(['launch/patient', 'patient/ImagingStudy.rs'])
  })

  it('grants narrower permissions under patient/*.rs', async () => {
    expect(await grantedScopes('patient/Patient.r')).toEqual(['patient/Patient.r'])
  })

  it('refuses permissions the wildcard does not hold', async () => {
    expect(await grantedScopes('launch/patient patient/Observation.c')).toEqual(['launch/patient'])
  })

  it('refuses system scopes while backend services may not register, even when allowed', async () => {
    const allowed = { 'client_registration.allowed_scopes': 'openid,system/*.rs' }
    expect(await grantedScopes('openid system/Patient.rs', allowed)).toEqual(['openid'])
    expect(await grantedScopes('openid system/Patient.rs', { ...allowed, 'client_registration.allow_backend_services': 'true' }))
      .toEqual(['openid', 'system/Patient.rs'])
  })
})

describe('configureClientScopes', () => {
  const served = async () => new Set(['ImagingStudy', 'Patient'])

  it('creates a granted scope the realm lacks and attaches it as optional', async () => {
    const kc = fakeKcAdmin({ realmScopes: [{ id: 'scope-launch-patient', name: 'launch/patient' }] })

    await configureClientScopes(kc.admin, 'client-uuid', 'smart_app_test', 'launch/patient patient/ImagingStudy.rs', served)

    expect(kc.createdScopes.map((scope) => scope.name)).toEqual(['patient/ImagingStudy.rs'])
    expect(kc.optionalScopeNames()).toContain('launch/patient')
    expect(kc.optionalScopeNames()).toContain('patient/ImagingStudy.rs')
  })

  it('creates no scope for a resource type no FHIR server serves', async () => {
    const kc = fakeKcAdmin()

    await configureClientScopes(kc.admin, 'client-uuid', 'smart_app_test', 'patient/Unheard.rs', served)

    expect(kc.createdScopes).toEqual([])
    expect(kc.optionalScopeNames()).not.toContain('patient/Unheard.rs')
  })
})
