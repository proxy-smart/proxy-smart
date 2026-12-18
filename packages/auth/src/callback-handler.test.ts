// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * callback-handler.test.ts — TDD for patient-picker gate
 *
 * Bug: A Patient user (fhirUser = "Patient/X") should NEVER see the patient picker.
 * Even when autoResolvePatient fails (returns null), the callback handler should
 * fall back to the session's fhirUser attribute to auto-set the patient.
 */

import { describe, test, expect } from 'bun:test'
import {
  ACCOUNT_NOT_LINKED_MESSAGE,
  PRACTITIONER_REQUIRED_MESSAGE,
  handleCallback,
  handlePatientSelect,
  type CallbackParams,
  type CallbackHandlerDeps,
} from './callback-handler'
import { MemoryStore } from './stores/memory'
import { makeLaunchSession, testProxyConfig } from './test-fixtures'
import type { SmartProxyResult } from './types'

/** The `error` of an authorization refusal sent back to the client's redirect_uri. */
function refusal(result: SmartProxyResult): string | null {
  if (result.type !== 'redirect') return null
  const url = new URL(result.url)
  expect(url.origin + url.pathname).toBe('https://app.example.com/callback')
  expect(url.searchParams.get('state')).toBe('abc123')
  return url.searchParams.get('error')
}

const BASE_CONFIG = testProxyConfig()

const SESSION = {
  clientState: 'abc123',
  clientId: 'patient-portal',
  scope: 'openid fhirUser patient/*.rs launch/patient',
  needsPatientPicker: true,
}

describe('callback-handler: patient picker gate', () => {
  test('Practitioner found only by autoResolvePatient reaches the picker', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true }))

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async (session) => {
        session.fhirUser = 'Practitioner/example-practitioner'
        session.userSub = 'user-1'
        return null
      },
    }

    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(result.type === 'redirect' && result.url).toContain('/patient-picker/')
    expect((await store.get('session-key'))?.fhirUser).toBe('Practitioner/example-practitioner')
    expect((await store.get('session-key'))?.userSub).toBe('user-1')
  })

  test('Patient user: skips picker when autoResolvePatient succeeds', async () => {
    const store = new MemoryStore()
    const session = makeLaunchSession({ ...SESSION, needsPatientPicker: true })
    await store.set('session-key', session)

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async () => 'jonas-berger',
    }

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    // Should forward to client, NOT to picker
    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).not.toContain('patient-picker')

    // Session should have patient set
    const updated = await store.get('session-key')
    expect(updated?.patient).toBe('jonas-berger')
    expect(updated?.needsPatientPicker).toBe(false)
  })

  test('Patient user: skips picker even when autoResolvePatient FAILS (returns null) — uses session fhirUser', async () => {
    const store = new MemoryStore()
    const session = makeLaunchSession({
      ...SESSION,
      needsPatientPicker: true,
      fhirUser: 'Patient/jonas-berger', // This is populated from Keycloak protocol mapper
    })
    await store.set('session-key', session)

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      // Simulates Keycloak admin API failure — returns null
      autoResolvePatient: async () => null,
    }

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    // Should STILL forward to client, NOT show picker
    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).not.toContain('patient-picker')

    // Session should have patient auto-resolved from fhirUser
    const updated = await store.get('session-key')
    expect(updated?.patient).toBe('jonas-berger')
    expect(updated?.needsPatientPicker).toBe(false)
  })

  test('Patient user: skips picker when NO autoResolvePatient hook provided — uses session fhirUser', async () => {
    const store = new MemoryStore()
    const session = makeLaunchSession({
      ...SESSION,
      needsPatientPicker: true,
      fhirUser: 'Patient/jonas-berger',
    })
    await store.set('session-key', session)

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      // No autoResolvePatient hook at all
    }

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    // Should forward to client, NOT show picker
    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).not.toContain('patient-picker')

    const updated = await store.get('session-key')
    expect(updated?.patient).toBe('jonas-berger')
    expect(updated?.needsPatientPicker).toBe(false)
  })

  test('Practitioner user: STILL shows picker when autoResolvePatient fails', async () => {
    const store = new MemoryStore()
    const session = makeLaunchSession({
      ...SESSION,
      needsPatientPicker: true,
      fhirUser: 'Practitioner/example-practitioner',
    })
    await store.set('session-key', session)

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async () => null,
    }

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    // Practitioner SHOULD see the picker
    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('patient-picker')
  })

  test('No fhirUser on session: REFUSES the picker rather than showing it', async () => {
    /*
     * This asserted the opposite until the picker was gated, and the old expectation was the hole:
     * the picker is a searchable directory of every Patient on the server, so an identity we cannot
     * place must not reach it. "No resolved patient" is not evidence of being a clinician.
     */
    const store = new MemoryStore()
    const session = makeLaunchSession({
      ...SESSION,
      needsPatientPicker: true,
      // No fhirUser set
    })
    await store.set('session-key', session)

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async () => null,
    }

    const params: CallbackParams = { state: 'session-key', code: 'auth-code-123' }
    const { result } = await handleCallback(params, deps)

    expect(refusal(result)).toBe('access_denied')
    expect(await store.get('session-key')).toBeNull()
  })

  test('Practitioner: the picker is cleared on the session, not merely redirected to', async () => {
    // `pickerAllowed` is what /auth/patient-search checks, so the gate must record its decision.
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: 'Practitioner/dr-smith' }))

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async () => null,
    }

    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(result.type).toBe('redirect')
    expect((await store.get('session-key'))?.pickerAllowed).toBe(true)
  })
})

describe('callback-handler: Person fhirUser reaches the token endpoint', () => {
  /*
   * REGRESSION. SMART allows `fhirUser` to name a Person, and Max Health's IdP emits exactly
   * that (one Person per human, linking out to their Patient and/or Practitioner). The picker
   * gate could only place `Patient/*`, so every such user was refused with "Selecting a patient
   * requires a practitioner account" — a patient told to be a clinician. The token endpoint
   * resolves Person → Patient per client, so the launch has to be allowed to reach it.
   */
  test('Person: forwards to the client instead of refusing with 403', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: 'Person/1007' }))

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async () => null,
    }

    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).not.toContain('patient-picker')
  })

  test('Person: never gets picker access, since it resolves to its OWN patient downstream', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: 'Person/1007' }))

    const deps: CallbackHandlerDeps = { config: BASE_CONFIG, store, autoResolvePatient: async () => null }
    await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    // The directory stays practitioner-only; deferring must not hand out `pickerAllowed`.
    expect((await store.get('session-key'))?.pickerAllowed).toBeUndefined()
    expect((await store.get('session-key'))?.needsPatientPicker).toBe(false)
  })

  test('Person as an absolute reference is recognised too', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({
      ...SESSION,
      needsPatientPicker: true,
      fhirUser: 'https://fhir.example.com/Person/1007',
    }))

    const deps: CallbackHandlerDeps = { config: BASE_CONFIG, store, autoResolvePatient: async () => null }
    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).not.toContain('patient-picker')
  })

  test('no fhirUser at all: refused as an unfinished sign-up, not as a missing practitioner role', async () => {
    // The account was never linked to a patient record, which the user can fix themselves.
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: undefined }))

    const deps: CallbackHandlerDeps = { config: BASE_CONFIG, store, autoResolvePatient: async () => null }
    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(refusal(result)).toBe('access_denied')
    expect(result.type === 'redirect' && new URL(result.url).searchParams.get('error_description')).toBe(ACCOUNT_NOT_LINKED_MESSAGE)
    expect(await store.get('session-key')).toBeNull()
  })

  test('identity the host could not look up: deferred to the token endpoint, not refused as unlinked', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: undefined }))

    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      autoResolvePatient: async (session) => {
        session.identityUnresolved = true
        return null
      },
    }
    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect((await store.get('session-key'))?.pickerAllowed).toBeUndefined()
  })

  test('RelatedPerson is NOT a Person: still refused, because the token endpoint cannot place it', async () => {
    /*
     * Deferral covers exactly what `resolveFhirUserForClient` can resolve. Letting a
     * RelatedPerson through would issue a token carrying `launch/patient` and no patient,
     * which SMART forbids — the EHR SHALL establish a patient in context.
     */
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: 'RelatedPerson/carer-9' }))

    const deps: CallbackHandlerDeps = { config: BASE_CONFIG, store, autoResolvePatient: async () => null }
    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(refusal(result)).toBe('access_denied')
    // An identity that exists but cannot be placed is the clinical route, not a sign-up gap.
    expect(result.type === 'redirect' && new URL(result.url).searchParams.get('error_description')).toBe(PRACTITIONER_REQUIRED_MESSAGE)
  })

  test('a resolved patient still wins over deferral', async () => {
    // Deferral is the fallback for an unplaceable identity, not a bypass of real context.
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession({ ...SESSION, needsPatientPicker: true, fhirUser: 'Person/1007' }))

    const deps: CallbackHandlerDeps = { config: BASE_CONFIG, store, autoResolvePatient: async () => '1008' }
    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123' }, deps)

    expect(result.type).toBe('redirect')
    expect((await store.get('session-key'))?.patient).toBe('1008')
    expect((await store.get('session-key'))?.needsPatientPicker).toBe(false)
  })
})

describe('handlePatientSelect: duplicate submission guard', () => {
  test('returns redirect idempotently when patient already selected', async () => {
    const store = new MemoryStore()
    const session = makeLaunchSession({
      ...SESSION,
      needsPatientPicker: false,
      patient: 'test-patient-123',
    })
    await store.set('session-key', session)

    const result = await handlePatientSelect(
      { session: 'session-key', code: 'auth-code-456', patient: 'different-patient' },
      { config: BASE_CONFIG, store },
    )

    // Should redirect to client with original patient (not overwrite)
    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')
    expect(result.type === 'redirect' && result.url).toContain('code=auth-code-456')
    expect(result.type === 'redirect' && result.url).toContain('state=abc123')

    // Patient should remain unchanged
    const updated = await store.get('session-key')
    expect(updated?.patient).toBe('test-patient-123')
  })

  test('allows selection when patient has not been chosen yet', async () => {
    const store = new MemoryStore()
    const session = makeLaunchSession({ ...SESSION, needsPatientPicker: true, pickerAllowed: true })
    await store.set('session-key', session)

    const result = await handlePatientSelect(
      { session: 'session-key', code: 'auth-code-789', patient: 'new-patient' },
      { config: BASE_CONFIG, store },
    )

    expect(result.type).toBe('redirect')
    expect(result.type === 'redirect' && result.url).toContain('app.example.com/callback')

    const updated = await store.get('session-key')
    expect(updated?.patient).toBe('new-patient')
    expect(updated?.needsPatientPicker).toBe(false)
  })

  test('returns error for expired session', async () => {
    const store = new MemoryStore()

    const result = await handlePatientSelect(
      { session: 'nonexistent', code: 'auth-code', patient: 'patient-1' },
      { config: BASE_CONFIG, store },
    )

    expect(result.type).toBe('error')
    expect(result.type === 'error' && result.status).toBe(400)
  })
})

describe('callback-handler: a client that does not admit the user', () => {
  const STANDALONE = { clientState: 'abc123', clientId: 'dtr-app', scope: 'openid fhirUser launch user/*.rs' }

  test('is refused with access_denied before the code reaches the client', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession(STANDALONE))
    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      admitUser: async () => ({ error: 'access_denied', error_description: 'This app is only available to Practitioner accounts.' }),
    }

    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123', session_state: 'kc-1' }, deps)

    expect(refusal(result)).toBe('access_denied')
    expect(result.type === 'redirect' && new URL(result.url).searchParams.get('code')).toBeNull()
    expect(await store.get('session-key')).toBeNull()
  })

  test('continues to the client when the user is admitted', async () => {
    const store = new MemoryStore()
    await store.set('session-key', makeLaunchSession(STANDALONE))
    const seen: CallbackParams[] = []
    const deps: CallbackHandlerDeps = {
      config: BASE_CONFIG,
      store,
      admitUser: async (_session, params) => {
        seen.push(params)
        return null
      },
    }

    const { result } = await handleCallback({ state: 'session-key', code: 'auth-code-123', session_state: 'kc-1' }, deps)

    expect(result.type === 'redirect' && new URL(result.url).searchParams.get('code')).toBe('auth-code-123')
    expect(seen[0]?.session_state).toBe('kc-1')
  })
})
