// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { studyUidsOf } from '../dicom-uid'
import { isRecord } from '../type-guards'
import { refusal, type Refusal } from '../access-decision'
import { logger } from '../logger'
import { upstreamFetch, type UpstreamFetch } from '../upstream-fetch'
import { screenSharedPatientAnswer } from './patient-scope'
import { applySelectiveFilter, type SelectiveScope } from './scope'
import { getServiceAccountToken } from '../service-account'
import { TenantMap } from '../cache/tenant-map'

export interface ShareImaging {
  patientId: string
  fhirServerUrl: string
  studyInstanceUID?: string
  selective?: SelectiveScope
}

export interface SharedStudiesDeps {
  fetch: UpstreamFetch
  token: () => Promise<string>
}

const STUDY_LOOKUP_LIMIT = 1000
const CACHE_TTL_MS = 60_000
const MAX_CACHED = 5_000

const defaultDeps: SharedStudiesDeps = { fetch: upstreamFetch, token: () => getServiceAccountToken() }
const cache = new TenantMap<{ uids: string[]; expiresAt: number }>()

export function clearSharedStudiesCache(): void {
  cache.clear()
}

/** The patient's DICOM studies as their ImagingStudies name them, kept to what the share covers; null when the lookup failed. */
export async function patientStudyUids(share: ShareImaging, deps: SharedStudiesDeps = defaultDeps): Promise<string[] | null> {
  try {
    const token = await deps.token()
    const query = new URLSearchParams({ patient: `Patient/${share.patientId}`, _count: String(STUDY_LOOKUP_LIMIT) })
    const resp = await deps.fetch(`${share.fhirServerUrl}/ImagingStudy?${query}`, {
      headers: { accept: 'application/fhir+json', authorization: `Bearer ${token}` },
    })
    if (!resp.ok) {
      logger.auth.warn('Shared patient studies could not be listed', { status: resp.status })
      return null
    }
    const shared = { patientId: share.patientId, serverUrl: share.fhirServerUrl }
    const screened = screenSharedPatientAnswer(await resp.json(), shared)
    const kept = share.selective ? applySelectiveFilter(screened.body, share.selective).body : screened.body
    const uids = studyUidsOf(kept)
    return share.studyInstanceUID ? uids.filter((uid) => uid === share.studyInstanceUID) : uids
  } catch (error) {
    logger.auth.warn('Shared patient studies could not be listed', { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** {@link patientStudyUids} for one share link, remembered briefly since a viewer fetches many frames per study. */
export async function sharedStudyUids(shlId: string, share: ShareImaging, deps: SharedStudiesDeps = defaultDeps): Promise<string[] | null> {
  const cached = cache.get(shlId)
  if (cached && cached.expiresAt > Date.now()) return cached.uids
  const uids = await patientStudyUids(share, deps)
  if (uids === null) return null
  if (cache.size >= MAX_CACHED) cache.clear()
  cache.set(shlId, { uids, expiresAt: Date.now() + CACHE_TTL_MS })
  return uids
}

/** Whether any ImagingStudy on the server, whoever's, names this study as the DICOMweb proxy finds it; null when the lookup failed. */
export async function studyFiled(fhirServerUrl: string, studyUid: string, deps: SharedStudiesDeps = defaultDeps): Promise<boolean | null> {
  try {
    const token = await deps.token()
    const query = new URLSearchParams({ identifier: `urn:oid:${studyUid},${studyUid}`, _summary: 'count' })
    const resp = await deps.fetch(`${fhirServerUrl}/ImagingStudy?${query}`, {
      headers: { accept: 'application/fhir+json', authorization: `Bearer ${token}` },
    })
    const bundle: unknown = resp.ok ? await resp.json() : null
    return isRecord(bundle) && typeof bundle.total === 'number' ? bundle.total > 0 : null
  } catch (error) {
    logger.auth.warn('Whether a study is filed could not be checked', { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

export interface ShareFiling {
  /** The studies the share holds. */
  studies: readonly string[]
  /** A study-scoped share files into its own study only. */
  studyScoped: boolean
  fhirServerUrl: string
}

/** A share files imaging into a study it holds, or, sharing the whole record, into a study no ImagingStudy names yet. */
export async function shareFilingRefusal(studyUid: string | null, share: ShareFiling, deps: SharedStudiesDeps = defaultDeps): Promise<Refusal | null> {
  const outside = refusal('This link may only add imaging to the patient and studies it shares.')
  if (!studyUid) return outside
  if (share.studies.includes(studyUid)) return null
  if (share.studyScoped) return outside
  const filed = await studyFiled(share.fhirServerUrl, studyUid, deps)
  if (filed === null) return refusal('Whether this study may be added to could not be checked right now.', 'upstream_error', 503)
  return filed ? outside : null
}
