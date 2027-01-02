// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { literalReferenceTarget } from '@proxy-smart/guards'
import type { IdentityCandidate } from '@proxy-smart/auth'
import { refusal, upstreamUnverifiable, type AccessDecision } from './access-decision'
import { TenantTtlCache } from './cache/tenant-ttl-cache'
import { screensConsent } from './consent/consent-screen'
import { periodCovers } from './consent/provision-rules'
import { resolveTokenPatientId } from './patient-context'
import { isCompartmentWrite } from './patient-compartment/write-confinement'
import { lookupStored, type StoredLookupContext } from './patient-compartment/stored-resource'
import type { AccessControlContext } from './smart-access-control'
import { isRecord, optionalString } from './type-guards'

export type Relation =
  | { status: 'acts-for'; patientId: string }
  | { status: 'ended' }
  | { status: 'unverifiable' }

/** How long a relation that ended upstream may still be honoured. */
export const RELATION_TTL_MS = 60_000
const relations = new TenantTtlCache<Relation>({ ttlMs: RELATION_TTL_MS, maxEntries: 10_000, cleanupIntervalMs: 60_000 })

/** Who decides over the chart's access: the patient, never someone acting for them. */
const ACCESS_RECORDS: ReadonlySet<string> = new Set(['Consent', 'Person', 'RelatedPerson'])

/** Whether a stored RelatedPerson acts for a patient now, and for whom. */
export function relationOf(resource: Record<string, unknown>, serverUrl: string): Relation {
  const period = isRecord(resource.period)
    ? { start: optionalString(resource.period.start), end: optionalString(resource.period.end) }
    : undefined
  if (resource.active === false || periodCovers(period) !== 'covers') return { status: 'ended' }
  const reference = isRecord(resource.patient) ? optionalString(resource.patient.reference) : undefined
  const target = reference ? literalReferenceTarget(reference, serverUrl) : null
  return target?.local && target.type === 'Patient' ? { status: 'acts-for', patientId: target.id } : { status: 'ended' }
}

/** The patient a `RelatedPerson/id` acts for while the relation is active and within its period. */
export function relationTo(ctx: StoredLookupContext, relative: string): Promise<Relation> {
  return relations.getOrLoad(`${ctx.serverUrl}|${relative}`, async (): Promise<Relation> => {
    const stored = await lookupStored(ctx, 'RelatedPerson', relative.slice('RelatedPerson/'.length), 'related person lookup')
    if (stored.status === 'unverifiable') return stored
    return stored.status === 'found' ? relationOf(stored.resource, ctx.serverUrl) : { status: 'ended' }
  }, (relation) => (relation.status === 'unverifiable' ? 0 : RELATION_TTL_MS))
}

/** Forget what was read about relations, for tests and administrative resets. */
export function clearRelations(): void {
  relations.clear()
}

/** A Patient's name as one line. */
export function patientName(patient: Record<string, unknown>): string | undefined {
  const names: unknown[] = Array.isArray(patient.name) ? patient.name : []
  const name = names.find(isRecord)
  if (!name) return undefined
  const given: unknown[] = Array.isArray(name.given) ? name.given : []
  return optionalString(name.text)
    ?? optionalString([...given, name.family].filter((part) => typeof part === 'string').join(' ').trim())
}

/** A relative as a choice at sign-in, labelled with the patient's name; null once the relation ended. */
export async function relativeCandidate(ctx: StoredLookupContext, reference: string): Promise<IdentityCandidate | null> {
  const relation = await relationTo(ctx, reference)
  if (relation.status === 'unverifiable') throw new Error(`${reference} could not be read`)
  if (relation.status === 'ended') return null
  const patient = await lookupStored(ctx, 'Patient', relation.patientId, 'related patient name lookup')
  const display = patient.status === 'found' ? patientName(patient.resource) : undefined
  return { reference, resourceType: 'RelatedPerson', patient: relation.patientId, ...(display && { display }) }
}

/** Whether someone signed in as `relative` may make this request, and the one patient it is confined to. */
export async function relativeAccess(ctx: AccessControlContext, relative: string): Promise<AccessDecision<{ patientId: string }>> {
  const relation = await relationTo(ctx, relative)
  if (relation.status === 'unverifiable') return upstreamUnverifiable('Whether you still act for this patient could not be checked right now. Please try again.')
  if (relation.status === 'ended') return refusal('You no longer act for this patient.')
  const opened = await resolveTokenPatientId(ctx.tokenPayload)
  // Consent is decided by the token's patient, or record by record for user-level grants; without either it was not asked.
  if (!opened && !screensConsent(ctx.tokenPayload)) return refusal('This sign-in did not open a patient\'s record. Sign in again through the app.')
  if (opened && opened !== relation.patientId) return refusal('This sign-in acts for a different patient.')
  const resourceType = ctx.resourcePath.split(/[/?]/)[0] ?? ''
  if (ACCESS_RECORDS.has(resourceType) && isCompartmentWrite(ctx.method, ctx.resourcePath)) {
    return refusal(`Only the patient may change who has access to their record, so a ${resourceType} cannot be written here.`)
  }
  return { allowed: true, patientId: relation.patientId }
}
