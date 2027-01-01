// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Context } from 'elysia'
import { validateToken } from '@/lib/auth'
import { extractBearer } from '@maxhealth.tech/mcp-http/verify'
import { actingRelative, normalizeFhirUser } from '@/lib/patient-context'
import { bareId, resolveCallerIdentity } from '@/lib/caller-identity'
import { logger } from '@/lib/logger'
import type { ErrorResponseType } from '@/schemas'

export type TokenPayload = Awaited<ReturnType<typeof validateToken>>

export interface PatientCaller {
  token: string
  payload: TokenPayload
  patientId: string
}

export const NOT_THE_PATIENT = 'Only the patient may read this. The token\'s fhirUser must be the Patient, '
  + 'or a Person linked to it; a launch that only names the patient is not enough.'

/** A caller with a valid token, whoever it speaks for. */
export async function authenticateCaller(
  headers: Record<string, string | undefined>,
  set: Context['set'],
): Promise<{ token: string; payload: TokenPayload } | ErrorResponseType> {
  const token = extractBearer(headers.authorization)
  if (!token) {
    set.status = 401
    return { error: 'Authorization header required' }
  }
  try {
    return { token, payload: await validateToken(token) }
  } catch {
    set.status = 401
    return { error: 'Invalid or expired token' }
  }
}

/**
 * The caller as the patient themself: fhirUser is the Patient, or a Person linked to one.
 * A patient claim or launch context only says whose chart is open, so it never qualifies.
 */
export async function authenticateSelfPatient(
  headers: Record<string, string | undefined>,
  set: Context['set'],
  action: string,
): Promise<PatientCaller | ErrorResponseType> {
  const caller = await authenticateCaller(headers, set)
  if ('error' in caller) return caller
  const { token, payload } = caller

  const fhirUser = typeof payload.fhirUser === 'string' ? normalizeFhirUser(payload.fhirUser) : ''
  const actsForAnother = await actingRelative(payload) !== undefined
  const patientId = actsForAnother ? null : fhirUser.startsWith('Patient/')
    ? bareId(fhirUser)
    : fhirUser.startsWith('Person/')
      ? (await resolveCallerIdentity({ fhirUser }, `Bearer ${token}`)).patientId
      : null
  if (!patientId) {
    set.status = 403
    logger.auth.warn(`${action} refused: caller is not the patient`, { clientId: payload.azp, fhirUserType: fhirUser.split('/')[0] || 'none' })
    return { error: NOT_THE_PATIENT }
  }

  return { token, payload, patientId }
}
