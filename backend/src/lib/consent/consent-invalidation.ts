// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { consentCache } from './consent-cache'
import { invalidateRecordCustody } from './record-custody'
import { clearDicomAccessCache } from '../dicomweb-access'
import { getRuntimeConsentConfig } from '../runtime-config'
import { PostgresFeedBackend, SharedFeed } from '../cache/shared-feed'
import { SHARED_SYNC_INTERVAL_MS } from '../cache/pg-expiring-table'
import { hasDatabaseUrl } from '../pg-pool'
import { referenceTarget } from '@proxy-smart/guards'
import { isRecord, optionalString, parseJson } from '../type-guards'

const EVERY_PATIENT = '*'

/** Which cached consent decisions a write makes stale: none, those of some patients, or all of them. */
export type ConsentChange = { kind: 'none' } | { kind: 'patients'; patientIds: string[] } | { kind: 'every' }

export interface FhirWrite {
  method: string
  resourcePath: string
  body?: string
}

/** DICOMweb decisions are kept per token and study, not per patient, so any consent change clears them all. */
function forget(patientId: string | null): void {
  if (patientId) consentCache.invalidatePatient(patientId)
  else consentCache.clear()
  invalidateRecordCustody(patientId ?? undefined)
  clearDicomAccessCache()
}

const feed = new SharedFeed({
  label: 'consent changes',
  shared: hasDatabaseUrl() ? new PostgresFeedBackend({ name: 'consent_change', column: 'patient_id' }) : null,
  apply: (row) => forget(row.value === EVERY_PATIENT ? null : row.value),
})

/** Forgets cached consent decisions for one patient, or for every patient: on this node at once, on the others at their next sync. */
export async function invalidateConsent(patientId: string | null): Promise<void> {
  forget(patientId)
  const horizon = Math.max(getRuntimeConsentConfig().cacheTtl, 2 * SHARED_SYNC_INTERVAL_MS)
  await feed.publish(patientId ?? EVERY_PATIENT, Date.now() + horizon)
}

function consentPatient(resource: unknown): string | null {
  if (!isRecord(resource) || resource.resourceType !== 'Consent' || !isRecord(resource.patient)) return null
  const reference = optionalString(resource.patient.reference)
  const target = reference ? referenceTarget(reference) : null
  return target?.type === 'Patient' ? target.id : null
}

const isConsentPath = (path: string): boolean => /^Consent(?:[/?]|$)/.test(path.replace(/^\/+/, ''))

/** A new Consent changes only its patient's decisions; any other write may have moved or removed one, so every patient's go. */
function entryChange(method: string, path: string, resource: unknown): ConsentChange {
  if (method === 'GET' || method === 'HEAD' || !isConsentPath(path)) return { kind: 'none' }
  const patientId = method === 'POST' && path.replace(/^\/+/, '') === 'Consent' ? consentPatient(resource) : null
  return patientId ? { kind: 'patients', patientIds: [patientId] } : { kind: 'every' }
}

function merge(changes: ConsentChange[]): ConsentChange {
  if (changes.some((change) => change.kind === 'every')) return { kind: 'every' }
  const patientIds = [...new Set(changes.flatMap((change) => (change.kind === 'patients' ? change.patientIds : [])))]
  return patientIds.length > 0 ? { kind: 'patients', patientIds } : { kind: 'none' }
}

/** The consent decisions a FHIR write through the proxy makes stale, a transaction Bundle's entries included. */
export function consentChangeOf(write: FhirWrite): ConsentChange {
  const body = write.body ? parseJson(write.body) : undefined
  if (write.method === 'POST' && write.resourcePath === '' && isRecord(body) && body.resourceType === 'Bundle') {
    const entries: unknown[] = Array.isArray(body.entry) ? body.entry : []
    return merge(entries.map((entry) => {
      if (!isRecord(entry) || !isRecord(entry.request)) return { kind: 'none' }
      return entryChange(optionalString(entry.request.method) ?? '', optionalString(entry.request.url) ?? '', entry.resource)
    }))
  }
  return entryChange(write.method, write.resourcePath, body)
}

/** Forgets what a Consent write made stale, everywhere. */
export async function forgetConsentWrite(write: FhirWrite): Promise<void> {
  const change = consentChangeOf(write)
  if (change.kind === 'every') await invalidateConsent(null)
  if (change.kind === 'patients') for (const patientId of change.patientIds) await invalidateConsent(patientId)
}
