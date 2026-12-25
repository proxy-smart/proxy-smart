// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, spyOn } from 'bun:test'
import KcAdminClient from '@keycloak/keycloak-admin-client'
import posture from '../src/lib/access-posture.json'
import { ENFORCEMENT_DEFAULTS } from '../src/lib/enforcement-mode'
import {
  changedFrom,
  getRuntimeAccessControlConfig,
  getRuntimeBrandConfig,
  getRuntimeConsentConfig,
  getRuntimeIalConfig,
  loadRuntimeConfig,
  saveAccessControlConfig,
  saveBrandConfig,
  saveConsentConfig,
  saveIalConfig,
} from '../src/lib/runtime-config'
import { saveOrgBranding } from '../src/lib/org-branding'
import { settingsChanges } from '../src/lib/settings-changes'
import { BASE_TEST_ENV, useTestEnv } from './helpers/test-env'
import { DEFAULT_SHARE_POLICY_URI } from '../src/lib/consent/types'

function fakeRealmAdmin(attributes: Record<string, string>) {
  const realm = { attributes: { ...attributes } }
  const admin = new KcAdminClient({ baseUrl: 'http://127.0.0.1:9', realmName: 'test' })
  admin.realms.findOne = async () => realm
  admin.realms.update = async (_query, rep) => { realm.attributes = { ...(rep.attributes ?? {}) } }
  return { admin, realm }
}

describe('access posture', () => {
  it('is the source of the enforcement defaults', () => {
    expect(posture.consent).toBe(ENFORCEMENT_DEFAULTS.consent)
    expect(posture.roleBasedFiltering).toBe(ENFORCEMENT_DEFAULTS.roleBasedFiltering)
    expect(posture.fhirAudience).toBe(ENFORCEMENT_DEFAULTS.fhirAudience)
    expect(posture.scopeEnforcement).toBe(ENFORCEMENT_DEFAULTS.scopeEnforcement)
  })

  it('keeps only the fields that differ', () => {
    expect(changedFrom({ a: 1, b: ['x'] }, { a: 1, b: ['y'] }, ['a', 'b'])).toEqual({ b: ['x'] })
  })
})

describe('saved settings store only what differs from the defaults', () => {
  useTestEnv()

  it.serial('saves an exemption without pinning the consent mode', async () => {
    const { admin, realm } = fakeRealmAdmin({ 'consent_settings.mode': 'audit-only', other: 'kept' })
    await saveConsentConfig(admin, { ...getRuntimeConsentConfig(), mode: ENFORCEMENT_DEFAULTS.consent, exemptClients: ['patient-portal'] })

    expect(realm.attributes).toEqual({ other: 'kept', 'consent_settings.exempt_clients': 'patient-portal' })
    expect(getRuntimeConsentConfig().mode).toBe(ENFORCEMENT_DEFAULTS.consent)
    expect(getRuntimeConsentConfig().exemptClients).toEqual(['patient-portal'])
  })

  it.serial('takes over what another node saved, and keeps it while the realm cannot be read', async () => {
    const { admin } = fakeRealmAdmin({ 'consent_settings.exempt_clients': 'saved-elsewhere' })
    admin.organizations.find = async () => []
    expect(await loadRuntimeConfig(admin)).toBe(true)
    expect(getRuntimeConsentConfig().exemptClients).toEqual(['saved-elsewhere'])

    admin.realms.findOne = async () => undefined
    expect(await loadRuntimeConfig(admin)).toBe(false)
    expect(getRuntimeConsentConfig().exemptClients).toEqual(['saved-elsewhere'])

    await saveConsentConfig(fakeRealmAdmin({}).admin, { ...getRuntimeConsentConfig(), exemptClients: [] })
  })

  it.serial('tells the other nodes once a change is stored', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    const org = { id: 'org-1', attributes: {} }
    admin.organizations.findOne = async () => org
    admin.organizations.updateById = async () => undefined
    const stored: number[] = []
    const announce = spyOn(settingsChanges, 'announce').mockImplementation(async () => { stored.push(Object.keys(realm.attributes).length) })
    try {
      await saveConsentConfig(admin, { ...getRuntimeConsentConfig(), exemptClients: ['app'] })
      expect(stored).toEqual([1])
      await saveBrandConfig(admin, getRuntimeBrandConfig())
      await saveOrgBranding(admin, org.id, {})
      expect(announce).toHaveBeenCalledTimes(3)
    } finally {
      announce.mockRestore()
      await saveConsentConfig(admin, { ...getRuntimeConsentConfig(), exemptClients: [] })
    }
  })

  it.serial('drops a saved mode once it is set back to the default', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    await saveAccessControlConfig(admin, { ...getRuntimeAccessControlConfig(), roleBasedFiltering: 'audit-only' })
    expect(realm.attributes['access_control.role_based_filtering']).toBe('audit-only')

    await saveAccessControlConfig(admin, { ...getRuntimeAccessControlConfig(), roleBasedFiltering: ENFORCEMENT_DEFAULTS.roleBasedFiltering })
    expect(realm.attributes).toEqual({})
    expect(getRuntimeAccessControlConfig().roleBasedFiltering).toBe(ENFORCEMENT_DEFAULTS.roleBasedFiltering)
  })
})

describe('the consent app as a SMART app', () => {
  useTestEnv()

  it.serial('keeps the chosen app through a save that does not send it', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    await saveConsentConfig(admin, { ...getRuntimeConsentConfig(), appClientId: 'consent-app' })

    const { appClientId: _omitted, ...withoutApp } = getRuntimeConsentConfig()
    await saveConsentConfig(admin, { ...withoutApp, cacheTtl: 1234 })

    expect(realm.attributes['consent_settings.app_client_id']).toBe('consent-app')
    expect(getRuntimeConsentConfig().appClientId).toBe('consent-app')
  })
})

describe.each([
  ['sharePolicyUri', 'share_policy_uri', DEFAULT_SHARE_POLICY_URI],
] as const)('the %s consent setting', (key, attribute, fallback) => {
  useTestEnv()

  it.serial('is saved per realm and dropped once set back to the default', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    await saveConsentConfig(admin, { ...getRuntimeConsentConfig(), [key]: 'https://clinic.example/policy' })
    expect(realm.attributes[`consent_settings.${attribute}`]).toBe('https://clinic.example/policy')
    expect(getRuntimeConsentConfig()[key]).toBe('https://clinic.example/policy')

    await saveConsentConfig(admin, { ...getRuntimeConsentConfig(), [key]: fallback })
    expect(realm.attributes[`consent_settings.${attribute}`]).toBeUndefined()
    expect(getRuntimeConsentConfig()[key]).toBe(fallback)
  })
})

const ONBOARDING = 'https://portal.example.org/onboarding'
const ENV_ONBOARDING = 'https://env.example.org/join'

describe('patient onboarding URL', () => {
  useTestEnv({ ...BASE_TEST_ENV, PATIENT_ONBOARDING_URL: undefined })

  it.serial('is saved as an IAL setting and served at runtime', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    await saveIalConfig(admin, { ...getRuntimeIalConfig(), onboardingUrl: ONBOARDING })

    expect(realm.attributes).toEqual({ 'ial_settings.onboarding_url': ONBOARDING })
    expect(getRuntimeIalConfig().onboardingUrl).toBe(ONBOARDING)
  })

  it.serial('survives a save from a client that does not send it', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    await saveIalConfig(admin, { ...getRuntimeIalConfig(), onboardingUrl: ONBOARDING })

    const { onboardingUrl: _omitted, ...withoutUrl } = getRuntimeIalConfig()
    await saveIalConfig(admin, { ...withoutUrl, verifyPatientLink: false })

    expect(realm.attributes['ial_settings.onboarding_url']).toBe(ONBOARDING)
    expect(getRuntimeIalConfig().onboardingUrl).toBe(ONBOARDING)
  })
})

describe('patient onboarding URL with PATIENT_ONBOARDING_URL set', () => {
  useTestEnv({ ...BASE_TEST_ENV, PATIENT_ONBOARDING_URL: ENV_ONBOARDING })

  it.serial('defaults to the env var and can be switched off from the admin UI', async () => {
    const { admin, realm } = fakeRealmAdmin({})
    await saveIalConfig(admin, { ...getRuntimeIalConfig(), onboardingUrl: null })
    expect(getRuntimeIalConfig().onboardingUrl).toBeNull()

    await saveIalConfig(admin, { ...getRuntimeIalConfig(), onboardingUrl: ENV_ONBOARDING })
    expect(realm.attributes['ial_settings.onboarding_url']).toBeUndefined()
    expect(getRuntimeIalConfig().onboardingUrl).toBe(ENV_ONBOARDING)
  })
})
