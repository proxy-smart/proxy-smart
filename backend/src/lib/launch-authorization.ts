// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Who may mint a launch code for which context. A launch code establishes the patient a token is
 * confined to, so naming a patient is reserved for that patient (directly or through their Person
 * links) and for a practitioner the patient's consent lets reach them with that app; a fhirUser may only name the caller.
 */

import { parseTokenScopes } from '@proxy-smart/auth'
import { normalizeFhirUser } from './patient-context'
import { bareId, defaultCallerIdentityDeps, resolveCallerIdentity, type CallerIdentityDeps, type FhirServerRef } from './caller-identity'
import { checkConsentFor, consentRefuses } from './consent/consent-service'
import { optionalString } from './type-guards'

export type LaunchMintDecision = { allowed: true } | { allowed: false; reason: string }

export interface LaunchMintRequest {
  patient?: string
  fhirUser?: string
  /** The client the code is for; authorize refuses it for any other. */
  clientId: string
  /** The FHIR server the launch is for; the default server when absent. */
  server?: FhirServerRef | null
}

/** The launch as the patient's consent sees it: this practitioner reading the patient's record through this client. */
export interface PatientReach {
  caller: Record<string, unknown>
  patientId: string
  clientId: string
  server: FhirServerRef
}

export interface LaunchMintDeps extends CallerIdentityDeps {
  consentPermits: (reach: PatientReach, authHeader: string) => Promise<boolean>
}

async function consentPermitsLaunch({ caller, patientId, clientId, server }: PatientReach, authHeader: string): Promise<boolean> {
  const result = await checkConsentFor({
    patientId,
    clientId,
    resourceType: 'Patient',
    resourceId: patientId,
    method: 'GET',
    resourcePath: `Patient/${patientId}`,
    serverName: server.identifier,
    scopes: [...parseTokenScopes(caller)],
    fhirUser: optionalString(caller.fhirUser) ?? null,
    userId: optionalString(caller.sub) ?? null,
  }, server.url, authHeader)
  return !consentRefuses(result)
}

export const defaultLaunchMintDeps: LaunchMintDeps = { ...defaultCallerIdentityDeps, consentPermits: consentPermitsLaunch }

/** The context a launch code is minted with, as an EHR or a launch Task supplies it. */
export interface LaunchMintContext extends Omit<LaunchMintRequest, 'server'> {
  encounter?: string
  intent?: string
  smartStyleUrl?: string
  tenant?: string
  needPatientBanner?: boolean
  fhirContext?: readonly unknown[]
  appContext?: string
  /** The FHIR base handed to the app as `iss`; the app's `aud` must then name it. */
  fhirBase?: string
}

export type LaunchMintOutcome =
  | { ok: true; launch: string; expiresIn: number }
  | { ok: false; status: number; error: string; error_description: string }

export async function authorizeLaunchMint(
  caller: Record<string, unknown>,
  request: LaunchMintRequest,
  authHeader: string,
  deps: LaunchMintDeps = defaultLaunchMintDeps,
): Promise<LaunchMintDecision> {
  const callerFhirUser = optionalString(caller.fhirUser)

  if (request.fhirUser && (!callerFhirUser || normalizeFhirUser(request.fhirUser) !== normalizeFhirUser(callerFhirUser))) {
    return { allowed: false, reason: 'fhirUser must name the caller' }
  }

  if (!request.patient) return { allowed: true }

  const identity = await resolveCallerIdentity(caller, authHeader, deps)
  if (identity.patientId && identity.patientId === bareId(request.patient)) return { allowed: true }
  if (identity.practitioner) {
    const server = request.server ?? await deps.server()
    if (!server) return { allowed: false, reason: 'no FHIR server holds the patient\'s consent' }
    const reach = { caller, patientId: bareId(request.patient), clientId: request.clientId, server }
    return await deps.consentPermits(reach, authHeader)
      ? { allowed: true }
      : { allowed: false, reason: 'the patient\'s consent does not let this practitioner reach them with this app' }
  }

  if (!identity.patientId && !callerFhirUser) {
    return { allowed: false, reason: 'the token carries no fhirUser claim, so the caller cannot be identified; request the fhirUser scope' }
  }
  return { allowed: false, reason: 'the caller may not launch for this patient' }
}
