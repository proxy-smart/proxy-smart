// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { logger } from '@/lib/logger'
import { resolveOnboardingUrl } from '@/lib/runtime-config'
import { getServerInfoByName, type FHIRServerInfo } from '@/lib/fhir-server-store'
import { authorizeLaunchMint } from '@/lib/launch-authorization'
import { isRecord, parseJsonRecord } from '@/lib/type-guards'
import type { LaunchSession, LaunchStepDeps, SmartProxyResult } from '@proxy-smart/auth'
import { smartProxyConfig, smartStore, smartLogger } from '../smart-proxy-setup'
import { upstreamFetch } from '@/lib/upstream-fetch'
import { confineConsentApp } from '@/lib/consent/consent-screen'
import type { PatientLookup } from '@/lib/consent/consent-app-access'

/** What every launch step after the IdP callback needs, with the onboarding link as configured now. */
export async function launchStepDeps(): Promise<LaunchStepDeps> {
  const accountSetupUrl = await resolveOnboardingUrl()
  return {
    config: smartProxyConfig,
    store: smartStore,
    logger: smartLogger,
    ...(accountSetupUrl && { accountSetupUrl }),
  }
}

interface PickerError {
  ok: false
  status: number
  error: string
  error_description: string
}

type PickerOutcome<T> = { ok: true; value: T } | PickerError

const fail = (status: number, error: string, error_description: string): PickerError =>
  ({ ok: false, status, error, error_description })

export function pickerErrorBody(failure: PickerError): { error: string; error_description: string } {
  return { error: failure.error, error_description: failure.error_description }
}

export const SESSION_EXPIRED_DESCRIPTION = 'Session expired. Please restart the authorization flow.'

export async function findPickerSession(sessionKey: unknown): Promise<PickerOutcome<{ key: string; session: LaunchSession }>> {
  if (typeof sessionKey !== 'string' || !sessionKey) return fail(400, 'invalid_request', 'Missing session parameter')
  const session = await smartStore.get(sessionKey)
  if (!session) return fail(401, 'session_expired', SESSION_EXPIRED_DESCRIPTION)
  return { ok: true, value: { key: sessionKey, session } }
}

async function pickerServer(aud: string | undefined): Promise<PickerOutcome<FHIRServerInfo>> {
  if (!aud) return fail(400, 'invalid_request', 'No FHIR server audience in session')

  const segments = new URL(aud).pathname.split('/').filter(Boolean)
  if (segments.length < 3) return fail(400, 'invalid_request', 'Cannot parse FHIR server from aud URL')

  const serverName = segments[segments.length - 2]
  const serverInfo = await getServerInfoByName(serverName)
  return serverInfo ? { ok: true, value: serverInfo } : fail(404, 'server_not_found', `FHIR server '${serverName}' not found`)
}

/** Searches the upstream FHIR server behind the session's `aud`, the path both pickers read through. */
export async function searchPickerUpstream(
  aud: string | undefined,
  resourceType: string,
  params: Record<string, string>,
): Promise<PickerOutcome<{ status: number; body: string }>> {
  const server = await pickerServer(aud)
  if (!server.ok) return server
  const serverInfo = server.value

  const upstreamUrl = new URL(`${serverInfo.url}/${resourceType}`)
  for (const [key, value] of Object.entries(params)) upstreamUrl.searchParams.set(key, value)

  try {
    const res = await upstreamFetch(upstreamUrl.href, { headers: { Accept: 'application/fhir+json' } })
    return { ok: true, value: { status: res.status, body: await res.text() } }
  } catch (err) {
    logger.auth.error('Picker search proxy failed', {
      resourceType,
      error: err instanceof Error ? err.message : String(err),
    })
    return fail(502, 'upstream_error', 'Failed to reach FHIR server')
  }
}

/** Whether the signed-in user may launch into this patient, as a launch code minted for them would be judged. */
export async function sessionReachesPatient(session: LaunchSession, patient: string): Promise<boolean> {
  const server = await pickerServer(session.aud)
  if (!server.ok) return false
  const caller = { scope: session.scope, ...(session.fhirUser && { fhirUser: session.fhirUser }), ...(session.userSub && { sub: session.userSub }) }
  return (await authorizeLaunchMint(caller, { patient, clientId: session.clientId, server: server.value }, '')).allowed
}

/** The consent app's picker shows patients who have not consented only to a targeted lookup, and only their demographics. */
async function pickerDemographics(session: LaunchSession, bundle: Record<string, unknown>, lookup: PatientLookup): Promise<Record<string, unknown> | null> {
  const server = await pickerServer(session.aud)
  if (!server.ok || !session.aud) return null
  const tokenPayload = { azp: session.clientId, scope: session.scope, ...(session.fhirUser && { fhirUser: session.fhirUser }), ...(session.userSub && { sub: session.userSub }) }
  const ctx = {
    tokenPayload, serverName: server.value.identifier, serverUrl: server.value.url, referenceBase: session.aud,
    authHeader: '', resourcePath: 'Patient', method: 'GET', patientLookup: lookup,
  }
  const { body } = await confineConsentApp(ctx, { status: 200, body: bundle })
  return isRecord(body) ? body : null
}

/** A Patient search answer cut to the patients the session may launch into; the total stays only when nothing was cut. */
export async function reachablePatientsOnly(session: LaunchSession, body: string, lookup: PatientLookup): Promise<string> {
  const parsed = parseJsonRecord(body)
  const bundle = parsed && await pickerDemographics(session, parsed, lookup)
  const entries: unknown[] = bundle && Array.isArray(bundle.entry) ? bundle.entry : []
  const kept = []
  for (const entry of entries) {
    const resource = isRecord(entry) ? entry.resource : undefined
    if (isRecord(resource) && resource.resourceType === 'OperationOutcome') kept.push(entry)
    if (isRecord(resource) && resource.resourceType === 'Patient' && typeof resource.id === 'string' && await sessionReachesPatient(session, resource.id)) kept.push(entry)
  }
  const complete = kept.length === entries.length && typeof bundle?.total === 'number' && bundle.total === entries.length
  return JSON.stringify({ resourceType: 'Bundle', type: 'searchset', ...(complete && { total: kept.length }), entry: kept })
}

export function resourceIdsInBundle(body: string, resourceType: string): string[] {
  const bundle = parseJsonRecord(body)
  if (!bundle || !Array.isArray(bundle.entry)) return []
  return bundle.entry.flatMap((entry: unknown) => {
    const resource = isRecord(entry) ? entry.resource : undefined
    return isRecord(resource) && resource.resourceType === resourceType && typeof resource.id === 'string'
      ? [resource.id]
      : []
  })
}

/** Picker submissions: a JSON caller gets the next URL in the body, a form post gets a 302. */
export function pickerSubmissionResponse(result: SmartProxyResult, contentType: string | undefined): Response {
  switch (result.type) {
    case 'redirect':
      return contentType?.includes('application/json')
        ? Response.json({ redirect_url: result.url })
        : new Response(null, { status: 302, headers: { Location: result.url } })
    case 'error':
      return Response.json({ error: result.error, error_description: result.error_description }, { status: result.status })
    case 'response':
      return Response.json(result.body, { status: result.status, headers: result.headers })
  }
}
