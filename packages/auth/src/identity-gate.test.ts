// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** A `Person` fhirUser resolved to one concrete identity, in the callback where a human can be asked. */
import { describe, test, expect } from 'bun:test'
import { handleCallback, handleIdentitySelect, type CallbackHandlerDeps } from './callback-handler'
import { enrichTokenResponse } from './token-enricher'
import { MemoryStore } from './stores/memory'
import type { IdentityCandidate } from './identity-choice'
import { makeCallbackDeps, makeLaunchSession } from './test-fixtures'
import type { LaunchSession } from './types'

const PATIENT: IdentityCandidate = { reference: 'Patient/1', resourceType: 'Patient' }
const PRACTITIONER: IdentityCandidate = { reference: 'Practitioner/2', resourceType: 'Practitioner' }
const CARER: IdentityCandidate = { reference: 'RelatedPerson/3', resourceType: 'RelatedPerson', patient: '7', display: 'Anna N' }

async function setup(session: Partial<LaunchSession>, identities: IdentityCandidate[] | Error) {
  const store = new MemoryStore()
  await store.set('session-key', makeLaunchSession({
    clientState: 'abc123',
    clientId: 'some-app',
    scope: 'openid fhirUser',
    aud: 'https://proxy.example.com/proxy-smart-backend/hapi-fhir-server/R4',
    needsPatientPicker: true,
    fhirUser: 'Person/9',
    ...session,
  }))
  const deps = makeCallbackDeps(store, {
    resolveIdentities: async () => {
      if (identities instanceof Error) throw identities
      return identities
    },
  })
  return { store, deps }
}

const callback = (deps: CallbackHandlerDeps) =>
  handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

describe('identity gate', () => {
  test('a human who is only a patient is never asked', async () => {
    const { store, deps } = await setup({ scope: 'openid fhirUser patient/*.rs' }, [PATIENT])

    const { result } = await callback(deps)

    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).not.toContain('choose=identity')
    const updated = await store.get('session-key')
    expect(updated?.fhirUser).toBe('Patient/1')
    expect(updated?.patient).toBe('1')
    expect(updated?.needsPatientPicker).toBe(false)
  })

  test('a standalone patient launch resolves to the Patient without asking, even when both exist', async () => {
    const { store, deps } = await setup({ scope: 'openid fhirUser launch/patient' }, [PATIENT, PRACTITIONER])

    const { result } = await callback(deps)

    expect(result.type === 'redirect' && result.url).not.toContain('choose=identity')
    expect((await store.get('session-key'))?.fhirUser).toBe('Patient/1')
  })

  test('asks when the human holds two identities and the request did not settle it', async () => {
    const { store, deps } = await setup({ scope: 'openid fhirUser user/Patient.rs' }, [PATIENT, PRACTITIONER])

    const { result } = await callback(deps)

    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('/patient-picker/?choose=identity')
    const updated = await store.get('session-key')
    expect(updated?.needsIdentityPicker).toBe(true)
    expect(updated?.identityOffered).toEqual([PATIENT, PRACTITIONER])
  })

  test('never interacts when the client sent prompt=none', async () => {
    const { store, deps } = await setup(
      { scope: 'openid fhirUser user/Patient.rs', prompt: 'none' },
      [PATIENT, PRACTITIONER],
    )

    const { result } = await callback(deps)

    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).not.toContain('choose=identity')
    expect((await store.get('session-key'))?.needsIdentityPicker).toBeFalsy()
  })

  test('an EHR launch resolves to the Practitioner without interrupting it', async () => {
    const { store, deps } = await setup(
      { scope: 'openid fhirUser launch', ehrLaunch: true, patient: '55' },
      [PATIENT, PRACTITIONER],
    )

    const { result } = await callback(deps)

    expect(result.type === 'redirect' && result.url).not.toContain('choose=identity')
    expect((await store.get('session-key'))?.fhirUser).toBe('Practitioner/2')
    // The EHR's patient stands: resolving the user must not overwrite the launch context.
    expect((await store.get('session-key'))?.patient).toBe('55')
  })

  test('a failure to read the Person falls through instead of failing the launch', async () => {
    const { deps } = await setup({ scope: 'openid fhirUser launch/patient' }, new Error('FHIR unreachable'))

    const { result } = await callback(deps)

    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
  })

  test('a consumer that never wired resolveIdentities is unchanged', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({
      clientState: 'abc123',
      clientId: 'some-app',
      scope: 'openid fhirUser launch/patient',
      needsPatientPicker: true,
      fhirUser: 'Person/9',
    }))

    const { result } = await handleCallback({ state: 'session-key', code: 'c' }, makeCallbackDeps(store))

    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
  })
})

describe('someone who acts for a relative', () => {
  const PATIENT_LAUNCH = 'openid fhirUser launch/patient patient/*.rs'

  test('is asked whose record to open, and opens the relative\'s as the RelatedPerson', async () => {
    const { store, deps } = await setup({ scope: PATIENT_LAUNCH }, [PATIENT, CARER])
    const { result } = await callback(deps)
    expect(result.type === 'redirect' && result.url).toContain('choose=identity')

    await handleIdentitySelect({ session: 'session-key', code: 'auth-code-123', identity: 'RelatedPerson/3' }, deps)

    expect(await store.get('session-key')).toMatchObject({ fhirUser: 'RelatedPerson/3', patient: '7', needsPatientPicker: false })
  })

  test.each(['Person/9', 'RelatedPerson/3'])('with nobody else\'s record to open, %s is not asked', async (fhirUser) => {
    const { store, deps } = await setup({ scope: PATIENT_LAUNCH, fhirUser }, [CARER])

    const { result } = await callback(deps)

    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(await store.get('session-key')).toMatchObject({ fhirUser: 'RelatedPerson/3', patient: '7' })
  })

  test('a silent sign-in never picks one of several relatives', async () => {
    const other: IdentityCandidate = { ...CARER, reference: 'RelatedPerson/4', patient: '8' }
    const { deps } = await setup({ scope: PATIENT_LAUNCH, prompt: 'none' }, [CARER, other])

    const { result } = await callback(deps)

    expect(result.type === 'redirect' && new URL(result.url).searchParams.get('error')).toBe('interaction_required')
  })

  test('an EHR launch keeps the patient it named', async () => {
    const { store, deps } = await setup({ scope: 'openid fhirUser launch', ehrLaunch: true, patient: '55' }, [PATIENT, CARER])
    await callback(deps)

    await handleIdentitySelect({ session: 'session-key', code: 'auth-code-123', identity: 'RelatedPerson/3' }, deps)

    expect((await store.get('session-key'))?.patient).toBe('55')
  })
})

describe('handleIdentitySelect', () => {
  async function offered() {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({
      clientState: 'abc123',
      clientId: 'some-app',
      scope: 'openid fhirUser',
      needsIdentityPicker: true,
      identityOffered: [PATIENT, PRACTITIONER],
      fhirUser: 'Person/9',
    }))
    return { store, deps: makeCallbackDeps(store) }
  }

  test('records the choice and forwards the code', async () => {
    const { store, deps } = await offered()

    const result = await handleIdentitySelect({ session: 'session-key', code: 'c', identity: 'Practitioner/2' }, deps)

    expect(result.type).toBe('redirect')
    const updated = await store.get('session-key')
    expect(updated?.fhirUser).toBe('Practitioner/2')
    expect(updated?.needsIdentityPicker).toBe(false)
  })

  test('choosing the Patient identity also establishes the patient context', async () => {
    const { store, deps } = await offered()

    await handleIdentitySelect({ session: 'session-key', code: 'c', identity: 'Patient/1' }, deps)

    expect((await store.get('session-key'))?.patient).toBe('1')
    expect((await store.get('session-key'))?.needsPatientPicker).toBe(false)
  })

  test('refuses an identity the session never offered', async () => {
    const { store, deps } = await offered()

    const result = await handleIdentitySelect({ session: 'session-key', code: 'c', identity: 'Practitioner/999' }, deps)

    expect(result.type === 'redirect' && new URL(result.url).searchParams.get('error')).toBe('access_denied')
    expect(await store.get('session-key')).toBeNull()
  })

  test('a duplicate submission repeats the redirect rather than refusing it', async () => {
    const { store, deps } = await offered()
    await handleIdentitySelect({ session: 'session-key', code: 'c', identity: 'Patient/1' }, deps)

    const again = await handleIdentitySelect({ session: 'session-key', code: 'c', identity: 'Patient/1' }, deps)

    expect(again.type).toBe('redirect')
    expect((await store.get('session-key'))?.fhirUser).toBe('Patient/1')
  })
})

describe('a user-level sign-in by a Person linking a Patient and a Practitioner', () => {
  const USER_LEVEL = 'openid fhirUser user/*.rs'

  async function signInChoosing(identity: string) {
    const { store, deps } = await setup({ scope: USER_LEVEL, needsPatientPicker: false }, [PATIENT, PRACTITIONER])
    const { result } = await callback(deps)
    expect(result.type === 'redirect' && result.url).toContain('choose=identity')
    expect((await store.get('session-key'))?.identityOffered).toEqual([PATIENT, PRACTITIONER])

    await handleIdentitySelect({ session: 'session-key', code: 'auth-code-123', identity }, deps)
    return enrichTokenResponse(
      {
        tokenPayload: { sub: 'user-1', fhirUser: 'Person/9' },
        clientId: 'some-app',
        redirectUri: 'https://app.example.com/callback',
        code: 'auth-code-123',
        grantedScope: USER_LEVEL,
      },
      deps,
    )
  }

  test('is offered both identities, and the token response names the one chosen', async () => {
    expect((await signInChoosing('Practitioner/2')).fhirUser).toBe('Practitioner/2')
    expect((await signInChoosing('Patient/1')).fhirUser).toBe('Patient/1')
  })
})
