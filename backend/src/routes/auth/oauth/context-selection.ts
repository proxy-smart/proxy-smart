// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * The pickers: choosing which identity a launch is for, which patient, and which encounter.
 *
 * Every endpoint here is reached with a launch-session key rather than a token,
 * because none exists yet. A session key is therefore not authorization on its
 * own: the patient endpoints additionally require `pickerAllowed`, which only
 * the callback gate sets, and only for an established practitioner. The encounter
 * endpoints only ever read and accept encounters of the patient already in context.
 */

import { Elysia } from 'elysia'
import { config } from '@/config'
import { logger } from '@/lib/logger'
import { resolveClientBrandColors } from '@/lib/org-branding'
import { getRuntimeConsentConfig, resolveConsentAppUrl } from '@/lib/runtime-config'
import { PATIENT_LOOKUP_LIMIT, isConsentApp, patientLookupOf } from '@/lib/consent/consent-app-access'
import { smartStore } from '../smart-proxy-setup'
import {
  awaitsEncounterChoice,
  continueLaunch,
  denyLaunch,
  handleEncounterSelect,
  handleIdentitySelect,
  handlePatientSelect,
  PRACTITIONER_REQUIRED_MESSAGE,
} from '@proxy-smart/auth'
import {
  findPickerSession,
  launchStepDeps,
  pickerErrorBody,
  pickerSubmissionResponse,
  reachablePatientsOnly,
  resourceIdsInBundle,
  searchPickerUpstream,
  sessionReachesPatient,
  SESSION_EXPIRED_DESCRIPTION,
} from './picker-support'
import { EncounterSelectBody, IdentitySelectBody, PatientSelectBody, PickerStepQuery } from '@/schemas'

/** Upstream Patient search params the picker may pass through. */
const ALLOWED_SEARCH_PARAMS = ['name', '_count', '_offset', '_sort', '_id', 'family', 'given', 'identifier', 'birthdate']

const PATIENT_OUT_OF_REACH = 'Your access to this patient\'s record through this app is not permitted by their consent.'

/** Upper bound on the encounters offered, newest first; the offer is also the allowlist. */
export const ENCOUNTER_PICKER_LIMIT = 50

const pickerUrl = (params: Record<string, string>): string => {
  const url = new URL(`${config.baseUrl}/patient-picker/`)
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value)
  }
  return url.href
}

const fhirJson = (status: number, body: string): Response =>
  new Response(body, { status, headers: { 'content-type': 'application/fhir+json' } })

export const contextSelectionRoutes = new Elysia({ tags: ['authentication'] })

  // ── Identity picker (→ the same React app, in its identity mode) ──
  .get('/identity-options', async ({ query, set }) => {
    const found = await findPickerSession(query.session)
    if (!found.ok) {
      set.status = found.status
      return pickerErrorBody(found)
    }

    // Only what the callback already offered: nothing is enumerable here.
    return {
      identities: (found.value.session.identityOffered ?? []).map(({ reference, resourceType, display }) => ({
        reference,
        resourceType,
        ...(display && { display }),
      })),
    }
  }, {
    detail: { summary: 'Identity Options (Picker)', description: 'The identities this launch session offered, for the identity picker SPA.', tags: ['authentication'] }
  })

  .post('/identity-select', async ({ body, headers }) => {
    return pickerSubmissionResponse(await handleIdentitySelect(body, await launchStepDeps()), headers['content-type'])
  }, {
    body: IdentitySelectBody,
    detail: { summary: 'Identity Selection', description: 'Records which of the signed-in person’s identities this launch is for.', tags: ['authentication'] }
  })

  // ── Patient picker redirect (→ React app at /patient-picker/) ──
  .get('/patient-select', async ({ query, redirect }) => {
    const { session: sessionKey, code } = query

    if (!sessionKey || !code) {
      return redirect(pickerUrl({
        error: 'invalid_request',
        error_description: 'Missing session or code parameter',
      }))
    }

    const session = await smartStore.get(sessionKey)
    if (!session) {
      return redirect(pickerUrl({
        error: 'session_expired',
        error_description: SESSION_EXPIRED_DESCRIPTION,
      }))
    }

    // Same gate as the search endpoint: the picker UI is only for users cleared to use it.
    if (!session.pickerAllowed && session.needsPatientPicker) {
      const denied = await denyLaunch(sessionKey, session, { error: 'access_denied', error_description: PRACTITIONER_REQUIRED_MESSAGE }, await launchStepDeps())
      return pickerSubmissionResponse(denied, undefined)
    }

    // Already chosen (e.g. browser back): resume where the launch is, encounter step or client.
    if (!session.needsPatientPicker && session.patient) {
      return pickerSubmissionResponse(await continueLaunch(sessionKey, code, await launchStepDeps()), undefined)
    }

    return redirect(pickerUrl({
      session: sessionKey,
      code,
      ...(session.aud ? { aud: session.aud } : {}),
    }))
  }, {
    query: PickerStepQuery,
    detail: { summary: 'Patient Picker Redirect', description: 'Redirects to the patient picker React app for standalone SMART launches.', tags: ['authentication'] }
  })

  .post('/patient-select', async ({ body, headers }) => {
    const session = body.session ? await smartStore.get(body.session) : null
    if (session?.pickerAllowed && session.needsPatientPicker && body.patient && !(await sessionReachesPatient(session, body.patient))) {
      logger.auth.warn('Patient selection refused: the patient is out of the user\'s reach', { clientId: session.clientId })
      return pickerSubmissionResponse({ type: 'error', status: 403, error: 'access_denied', error_description: PATIENT_OUT_OF_REACH }, headers['content-type'])
    }
    return pickerSubmissionResponse(await handlePatientSelect(body, await launchStepDeps()), headers['content-type'])
  }, {
    body: PatientSelectBody,
    detail: { summary: 'Patient Picker Submission', description: 'Receives patient selection from the picker UI.', tags: ['authentication'] }
  })

  // ── Patient search (session-validated, for patient picker SPA) ────────
  .get('/patient-search', async ({ query, set }) => {
    const found = await findPickerSession(query.session)
    if (!found.ok) {
      set.status = found.status
      return pickerErrorBody(found)
    }
    const { session } = found.value

    // pickerAllowed is set only by the callback gate for a practitioner; a session key alone is not enough.
    if (!session.pickerAllowed) {
      logger.auth.warn('Patient search refused: session was never cleared for the picker', {
        clientId: session.clientId,
      })
      set.status = 403
      return { error: 'access_denied', error_description: PRACTITIONER_REQUIRED_MESSAGE }
    }

    const params: Record<string, string> = {}
    for (const [key, value] of Object.entries(query)) {
      if (key !== 'session' && ALLOWED_SEARCH_PARAMS.includes(key) && typeof value === 'string') {
        params[key] = value
      }
    }

    const lookup = patientLookupOf(new URLSearchParams(params))
    if (lookup === 'targeted' && isConsentApp(getRuntimeConsentConfig(), session.clientId)) params._count = String(PATIENT_LOOKUP_LIMIT + 1)
    const upstream = await searchPickerUpstream(session.aud, 'Patient', params)
    if (!upstream.ok) {
      set.status = upstream.status
      return pickerErrorBody(upstream)
    }
    const { status, body } = upstream.value
    return fhirJson(status, status >= 200 && status < 300 ? await reachablePatientsOnly(session, body, lookup) : body)
  }, {
    detail: { summary: 'Patient Search (Picker)', description: 'Session-validated Patient search for the patient picker SPA, answering only the patients the signed-in practitioner may launch into.', tags: ['authentication'] }
  })

  // ── Encounter picker: the patient in context's encounters, newest first ──
  .get('/encounter-search', async ({ query, set }) => {
    const found = await findPickerSession(query.session)
    if (!found.ok) {
      set.status = found.status
      return pickerErrorBody(found)
    }
    const { key, session } = found.value

    const patient = session.patient
    if (!patient || !awaitsEncounterChoice(session)) {
      set.status = 403
      return { error: 'access_denied', error_description: 'This launch is not choosing an encounter.' }
    }

    const upstream = await searchPickerUpstream(session.aud, 'Encounter', {
      patient: patient.replace(/^Patient\//, ''),
      _sort: '-date',
      _count: String(ENCOUNTER_PICKER_LIMIT),
    })
    if (!upstream.ok) {
      set.status = upstream.status
      return pickerErrorBody(upstream)
    }

    const { status, body } = upstream.value
    if (status >= 200 && status < 300) {
      await smartStore.update(key, { encounterOffered: resourceIdsInBundle(body, 'Encounter') })
    }
    return fhirJson(status, body)
  }, {
    detail: { summary: 'Encounter Search (Picker)', description: 'Session-validated search of the selected patient’s encounters for standalone launch/encounter. Only the encounters returned here can be submitted.', tags: ['authentication'] }
  })

  .post('/encounter-select', async ({ body, headers }) => {
    return pickerSubmissionResponse(await handleEncounterSelect(body, await launchStepDeps()), headers['content-type'])
  }, {
    body: EncounterSelectBody,
    detail: { summary: 'Encounter Picker Submission', description: 'Records the encounter chosen for a standalone launch/encounter, or proceeds without one when the patient has none.', tags: ['authentication'] }
  })

  // ── Brand context (session-validated, for patient picker theming) ─────
  // The launching org's brand COLOUR for theming the picker; not the SMART User-access Brand.
  .get('/brand-context', async ({ query, set }) => {
    const found = await findPickerSession(query.session)
    if (!found.ok) {
      set.status = found.status
      return pickerErrorBody(found)
    }

    const { clientId } = found.value.session
    const brand = await resolveClientBrandColors(clientId)
    const consentAppUrl = isConsentApp(getRuntimeConsentConfig(), clientId) ? null : await resolveConsentAppUrl()

    set.headers['Cache-Control'] = 'no-store'
    return { ...brand, consentAppUrl }
  }, {
    detail: { summary: 'Brand Context (Picker)', description: 'Session-validated brand colour for theming the patient picker to the launching organization, and the consent app a practitioner asks a patient for access in, unless the launch is that app\'s own.', tags: ['authentication'] }
  })
