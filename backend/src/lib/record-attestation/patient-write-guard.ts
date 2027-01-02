// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// A patient, relative or caregiver neither removes nor silently rewrites what a clinician attested.

import { getFhirUserResourceType } from '@proxy-smart/auth'
import { refusal, upstreamUnverifiable, type Refusal } from '../access-decision'
import { CLINICIAN_SIGN_IN_TYPES } from '../clinician-sign-in'
import { resolveFhirUserForClient } from '../consent/person-resolver'
import type { EnforcementMode } from '../enforcement-mode'
import { recordAddition, versionsInOrder, type FhirResource } from '../fhir-authorship'
import { parseFhirPath } from '../fhir-capabilities'
import { logger } from '../logger'
import { fhirUserOfToken, issuedFhirUser, resolveTokenPatientId } from '../patient-context'
import { lookupStored } from '../patient-compartment/stored-resource'
import type { AccessControlContext } from '../smart-access-control'
import { RECORD_UPDATE_OPERATIONS } from '../smart-scope-grants'
import { parseJsonRecord } from '../type-guards'
import { clinicianAgent, isAttestedSinceAdded, tracksAuthorship } from './attestation'
import { EvidenceUnavailable, readProvenance, readVersions } from './evidence'
import { keepsOriginal } from './pending-edit'

const CHANGING_METHODS: ReadonlySet<string> = new Set(['PUT', 'PATCH', 'DELETE'])
const AUDIT_TYPES: ReadonlySet<string> = new Set(['Provenance', 'AuditEvent'])
/** The patient's own details and decisions, and work patient and clinician do together: a clinician named there attests nothing. */
const SHARED_TYPES: ReadonlySet<string> = new Set([
  'Patient', 'Person', 'RelatedPerson', 'Consent', 'Task', 'Appointment', 'AppointmentResponse', 'Communication', 'CommunicationRequest', 'Basic',
])

const CONDITIONAL_WRITE = 'A patient changes or deletes a record by its id, so that whether a clinician attested it can be checked.'

export interface PatientWriteRequest {
  body?: string
  /** The proxy's base for this server, which stands in for the server's own in what clients read and send back. */
  referenceBase: string
  historySupported: () => Promise<boolean>
}

/** A Person is a clinician when signed in as one, or, where the sign-in is not known, when linked to one. */
async function personIsClinician(ctx: AccessControlContext, person: string): Promise<boolean> {
  const issued = await issuedFhirUser(ctx.tokenPayload)
  const type = issued ? getFhirUserResourceType(issued) : undefined
  if (type && type !== 'Person') return CLINICIAN_SIGN_IN_TYPES.has(type)
  return await resolveFhirUserForClient(person, false, ctx.serverUrl, ctx.serverId, ctx.authHeader) !== undefined
}

/** Someone other than a clinician or a backend service is behind this token. */
async function writesAsMember(ctx: AccessControlContext): Promise<boolean> {
  const user = await fhirUserOfToken(ctx.tokenPayload)
  if (!user) return await resolveTokenPatientId(ctx.tokenPayload) !== null
  const type = getFhirUserResourceType(user) ?? ''
  if (type === 'Person') return !(await personIsClinician(ctx, user))
  return !CLINICIAN_SIGN_IN_TYPES.has(type)
}

/** The record as clients read it, with the proxy's base in place of the server's. */
function asRead(resource: FhirResource, serverUrl: string, referenceBase: string): FhirResource {
  return parseJsonRecord(JSON.stringify(resource).replaceAll(serverUrl, referenceBase)) ?? resource
}

async function storedVersions(ctx: AccessControlContext, type: string, id: string, historySupported: boolean): Promise<FhirResource[]> {
  if (historySupported) return readVersions(ctx, `${type}/${id}`)
  const stored = await lookupStored(ctx, type, id, 'attested record lookup')
  if (stored.status === 'unverifiable') throw new EvidenceUnavailable(`${type}/${id} could not be read`)
  return stored.status === 'found' ? [stored.resource] : []
}

async function decide(ctx: AccessControlContext, type: string, id: string, req: PatientWriteRequest): Promise<Refusal | null> {
  const reference = `${type}/${id}`
  if (AUDIT_TYPES.has(type)) {
    const [entry] = await storedVersions(ctx, type, id, false)
    return entry && (clinicianAgent(entry) || tracksAuthorship(entry))
      ? refusal(`${reference} is part of the record of who added and attested what, so a patient cannot change or delete it.`, 'record_attested')
      : null
  }
  const [versions, provenance] = await Promise.all([storedVersions(ctx, type, id, await req.historySupported()), readProvenance(ctx, reference)])
  const current = versionsInOrder(versions).at(-1)
  if (!current || !isAttestedSinceAdded({ versions, provenance }, await recordAddition(type, id, versions, provenance))) return null
  if (ctx.method === 'PUT') {
    const proposed = parseJsonRecord(req.body)
    if (proposed && keepsOriginal(asRead(current, ctx.serverUrl, req.referenceBase), asRead(proposed, ctx.serverUrl, req.referenceBase))) return null
    return refusal(`A clinician attested ${reference}. A patient's edit of it is saved as unverified and carries the original until a clinician approves it.`, 'record_attested')
  }
  return refusal(`A clinician attested ${reference}, so a patient cannot ${ctx.method === 'DELETE' ? 'delete' : 'change'} it. The organization that holds the record decides on such a request.`, 'record_attested')
}

/** Why a patient's change or delete of one stored record is refused, or null. */
export async function attestedRecordRefusal(ctx: AccessControlContext, mode: EnforcementMode, req: PatientWriteRequest): Promise<Refusal | null> {
  if (mode === 'disabled') return null
  const path = parseFhirPath(ctx.resourcePath, ctx.method)
  const { resourceType, resourceId } = path
  const changes = CHANGING_METHODS.has(ctx.method) || (ctx.method === 'POST' && !!path.operationName && RECORD_UPDATE_OPERATIONS.has(path.operationName))
  if (!changes || !resourceType || SHARED_TYPES.has(resourceType) || !(await writesAsMember(ctx))) return null

  const decision = !resourceId ? refusal(CONDITIONAL_WRITE) : await decide(ctx, resourceType, resourceId, req).catch((error: unknown) => {
    logger.fhir.error('Could not tell whether a clinician attested a record', { resourcePath: ctx.resourcePath, server: ctx.serverName }, error)
    return upstreamUnverifiable('Whether a clinician attested this record could not be checked right now. Please try again.')
  })
  if (!decision) return null
  logger.fhir.warn('Patient change of an attested record refused', { resourcePath: ctx.resourcePath, method: ctx.method, reason: decision.message, wouldDeny: mode !== 'enforce' })
  return mode === 'enforce' ? decision : null
}
