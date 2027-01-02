// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, test, expect } from 'bun:test'
import { handleCallback, handlePatientSelect, handleIdentitySelect } from './callback-handler'
import { handleEncounterSelect, awaitsEncounterChoice, DEFAULT_ENCOUNTER_PICKER_PATH } from './encounter-selection'
import { handleAuthorize } from './authorize-interceptor'
import { isStandaloneEncounterLaunch, parseScopes } from './smart-scopes'
import { MemoryStore } from './stores/memory'
import {
  TEST_BASE_URL,
  makeAuthorizeDeps,
  makeAuthorizeParams,
  makeCallbackDeps,
  makeLaunchSession,
} from './test-fixtures'
import type { LaunchSession, SmartProxyResult } from './types'

const AUD = `${TEST_BASE_URL}/proxy-smart-backend/hapi/R4`
const ENCOUNTER_SCOPES = 'openid fhirUser launch/patient launch/encounter patient/*.rs'
const SESSION = { clientState: 'abc123', clientId: 'encounter-app', scope: ENCOUNTER_SCOPES, aud: AUD }

function redirectUrl(result: SmartProxyResult): URL {
  if (result.type !== 'redirect') throw new Error(`expected a redirect, got ${result.type}`)
  return new URL(result.url)
}

function expectEncounterPicker(result: SmartProxyResult, sessionKey: string, code: string): void {
  const url = redirectUrl(result)
  expect(url.pathname).toBe('/patient-picker/')
  expect(url.searchParams.get('choose')).toBe('encounter')
  expect(url.searchParams.get('session')).toBe(sessionKey)
  expect(url.searchParams.get('code')).toBe(code)
  expect(url.searchParams.get('aud')).toBe(AUD)
  expect(url.searchParams.get('iss')).toBeNull()
}

function expectClient(result: SmartProxyResult, code: string): void {
  const url = redirectUrl(result)
  expect(url.origin + url.pathname).toBe('https://app.example.com/callback')
  expect(url.searchParams.get('code')).toBe(code)
  expect(url.searchParams.get('state')).toBe('abc123')
  expect(url.searchParams.get('iss')).toBe(TEST_BASE_URL)
}

describe('isStandaloneEncounterLaunch', () => {
  test('is true for launch/encounter without a launch code', async () => {
    expect(isStandaloneEncounterLaunch(parseScopes('openid launch/encounter'), false)).toBe(true)
  })

  test('is false when an EHR launch code supplies the context', async () => {
    expect(isStandaloneEncounterLaunch(parseScopes('launch launch/encounter'), true)).toBe(false)
  })

  test('is false without launch/encounter, even for a bare launch scope', async () => {
    expect(isStandaloneEncounterLaunch(parseScopes('openid launch launch/patient patient/*.rs'), false)).toBe(false)
  })
})

describe('awaitsEncounterChoice', () => {
  test('waits once a patient is known and no encounter is set', async () => {
    expect(awaitsEncounterChoice(makeLaunchSession({ ...SESSION, needsEncounterPicker: true, patient: 'p1' }))).toBe(true)
  })

  test('does not wait before a patient is known', async () => {
    expect(awaitsEncounterChoice(makeLaunchSession({ ...SESSION, needsEncounterPicker: true }))).toBe(false)
  })

  test('does not wait when an encounter is already in context', async () => {
    expect(awaitsEncounterChoice(makeLaunchSession({ ...SESSION, needsEncounterPicker: true, patient: 'p1', encounter: 'e1' }))).toBe(false)
  })

  test('never waits under prompt=none, which allows no interaction', async () => {
    expect(awaitsEncounterChoice(makeLaunchSession({ ...SESSION, needsEncounterPicker: true, patient: 'p1', prompt: 'none' }))).toBe(false)
  })
})

describe('handleAuthorize: standalone launch/encounter', () => {
  async function authorize(scope: string): Promise<LaunchSession> {
    const store = new MemoryStore()
    const { sessionKey } = await handleAuthorize(
      makeAuthorizeParams({ client_id: 'encounter-app', state: 's', scope, aud: AUD }),
      makeAuthorizeDeps(store),
    )
    const session = sessionKey ? await store.get(sessionKey) : null
    if (!session) throw new Error('expected an intercepted session')
    return session
  }

  test('marks the session for encounter selection', async () => {
    expect((await authorize(ENCOUNTER_SCOPES)).needsEncounterPicker).toBe(true)
  })

  test('establishes a patient first even when only launch/encounter was asked for', async () => {
    expect((await authorize('openid fhirUser launch/encounter')).needsPatientPicker).toBe(true)
  })

  test('leaves a launch without launch/encounter alone', async () => {
    expect((await authorize('openid fhirUser launch/patient patient/*.rs')).needsEncounterPicker).toBe(false)
  })
})

describe('handleCallback: encounter step', () => {
  test('a patient user is sent to the encounter picker once the patient resolves', async () => {
    const store = new MemoryStore()
    await store.set('k1', makeLaunchSession({ ...SESSION, needsPatientPicker: true, needsEncounterPicker: true, fhirUser: 'Patient/p1' }))

    const { result } = await handleCallback({ state: 'k1', code: 'c1' }, makeCallbackDeps(store))

    expectEncounterPicker(result, 'k1', 'c1')
    expect((await store.get('k1'))?.patient).toBe('p1')
  })

  test('an EHR-supplied encounter skips the picker', async () => {
    const store = new MemoryStore()
    await store.set('k2', makeLaunchSession({ ...SESSION, needsEncounterPicker: true, patient: 'p1', encounter: 'e1' }))

    const { result } = await handleCallback({ state: 'k2', code: 'c2' }, makeCallbackDeps(store))

    expectClient(result, 'c2')
  })

  test('prompt=none forwards without asking', async () => {
    const store = new MemoryStore()
    await store.set('k3', makeLaunchSession({ ...SESSION, needsEncounterPicker: true, patient: 'p1', prompt: 'none' }))

    const { result } = await handleCallback({ state: 'k3', code: 'c3' }, makeCallbackDeps(store))

    expectClient(result, 'c3')
  })
})

describe('handlePatientSelect: hands over to the encounter step', () => {
  test('a chosen patient leads to the encounter picker when launch/encounter was asked for', async () => {
    const store = new MemoryStore()
    await store.set('k4', makeLaunchSession({ ...SESSION, needsPatientPicker: true, pickerAllowed: true, needsEncounterPicker: true }))

    const result = await handlePatientSelect({ session: 'k4', code: 'c4', patient: 'p9' }, makeCallbackDeps(store))

    expectEncounterPicker(result, 'k4', 'c4')
    expect((await store.get('k4'))?.patient).toBe('p9')
  })

  test('a repeated submission returns to the encounter picker while it is still pending', async () => {
    const store = new MemoryStore()
    await store.set('k5', makeLaunchSession({ ...SESSION, needsPatientPicker: false, patient: 'p9', needsEncounterPicker: true }))

    const result = await handlePatientSelect({ session: 'k5', code: 'c5', patient: 'p9' }, makeCallbackDeps(store))

    expectEncounterPicker(result, 'k5', 'c5')
  })

  test('a session the practitioner gate never cleared cannot set a patient', async () => {
    const store = new MemoryStore()
    await store.set('k6', makeLaunchSession({ ...SESSION, needsPatientPicker: true }))

    const result = await handlePatientSelect({ session: 'k6', code: 'c6', patient: 'someone-else' }, makeCallbackDeps(store))

    expect(redirectUrl(result).searchParams.get('error')).toBe('access_denied')
    expect(await store.get('k6')).toBeNull()
  })
})

describe('handleIdentitySelect: hands over to the encounter step', () => {
  test('choosing the patient identity leads to the encounter picker', async () => {
    const store = new MemoryStore()
    await store.set('k7', makeLaunchSession({
      ...SESSION,
      needsIdentityPicker: true,
      identityOffered: [{ reference: 'Patient/p1', resourceType: 'Patient' }, { reference: 'Practitioner/d1', resourceType: 'Practitioner' }],
      needsEncounterPicker: true,
    }))

    const result = await handleIdentitySelect({ session: 'k7', code: 'c7', identity: 'Patient/p1' }, makeCallbackDeps(store))

    expectEncounterPicker(result, 'k7', 'c7')
  })
})

describe('handleEncounterSelect', () => {
  async function pending(overrides: Partial<LaunchSession> = {}): Promise<MemoryStore> {
    const store = new MemoryStore()
    await store.set('k', makeLaunchSession({ ...SESSION, needsEncounterPicker: true, patient: 'p1', encounterOffered: ['e1', 'e2'], ...overrides }))
    return store
  }

  test('binds an offered encounter and forwards the code', async () => {
    const store = await pending()

    const result = await handleEncounterSelect({ session: 'k', code: 'c', encounter: 'e2' }, makeCallbackDeps(store))

    expectClient(result, 'c')
    const session = await store.get('k')
    expect(session?.encounter).toBe('e2')
    expect(session?.needsEncounterPicker).toBe(false)
    expect(session?.encounterOffered).toBeUndefined()
  })

  test('accepts a typed reference to an offered encounter', async () => {
    const store = await pending()

    await handleEncounterSelect({ session: 'k', code: 'c', encounter: 'Encounter/e1' }, makeCallbackDeps(store))

    expect((await store.get('k'))?.encounter).toBe('e1')
  })

  test('refuses an encounter that was not offered for this patient', async () => {
    const store = await pending()

    const result = await handleEncounterSelect({ session: 'k', code: 'c', encounter: 'someone-elses' }, makeCallbackDeps(store))

    expect(redirectUrl(result).searchParams.get('error')).toBe('access_denied')
    expect(redirectUrl(result).searchParams.has('code')).toBe(false)
    expect(await store.get('k')).toBeNull()
  })

  test('proceeds without an encounter when none could be offered', async () => {
    const store = await pending({ encounterOffered: [] })

    const result = await handleEncounterSelect({ session: 'k', code: 'c' }, makeCallbackDeps(store))

    expectClient(result, 'c')
    expect((await store.get('k'))?.encounter).toBeUndefined()
    expect((await store.get('k'))?.needsEncounterPicker).toBe(false)
  })

  test('requires a choice when encounters were offered', async () => {
    const store = await pending()

    const result = await handleEncounterSelect({ session: 'k', code: 'c' }, makeCallbackDeps(store))

    expect(result.type === 'error' && result.status).toBe(400)
    expect((await store.get('k'))?.needsEncounterPicker).toBe(true)
  })

  test('refuses before a patient is in context', async () => {
    const store = await pending({ patient: undefined })

    const result = await handleEncounterSelect({ session: 'k', code: 'c', encounter: 'e1' }, makeCallbackDeps(store))

    expect(result.type === 'error' && result.status).toBe(400)
  })

  test('repeats the client redirect after the choice was made', async () => {
    const store = await pending({ needsEncounterPicker: false, encounter: 'e1', encounterOffered: undefined })

    const result = await handleEncounterSelect({ session: 'k', code: 'c', encounter: 'e2' }, makeCallbackDeps(store))

    expectClient(result, 'c')
    expect((await store.get('k'))?.encounter).toBe('e1')
  })

  test('rejects a missing session or code', async () => {
    const store = await pending()
    expect((await handleEncounterSelect({ code: 'c', encounter: 'e1' }, makeCallbackDeps(store))).type).toBe('error')
    expect((await handleEncounterSelect({ session: 'k', encounter: 'e1' }, makeCallbackDeps(store))).type).toBe('error')
  })

  test('rejects an expired session', async () => {
    const result = await handleEncounterSelect({ session: 'gone', code: 'c', encounter: 'e1' }, makeCallbackDeps(new MemoryStore()))
    expect(result.type === 'error' && result.status).toBe(400)
  })

  test('the default picker path is the patient picker bundle in encounter mode', async () => {
    expect(DEFAULT_ENCOUNTER_PICKER_PATH).toBe('/patient-picker/?choose=encounter')
  })
})
