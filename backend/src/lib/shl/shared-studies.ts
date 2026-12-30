// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { studyUidsOf } from '../dicom-uid'
import { refusal, type Refusal } from '../access-decision'
import { UPSTREAM_PAGE_SIZE, nextPageUrl } from '../fhir-bundle'
import { logger } from '../logger'
import { screenSharedPatientAnswer } from './patient-scope'
import { applySelectiveFilter, type SelectiveScope } from './scope'
import { TenantMap } from '../cache/tenant-map'
import { serviceLookupDeps, studyFiled, studyFiling, type ServiceLookupDeps } from '../imaging/study-filing'

export interface ShareImaging {
  patientId: string
  fhirServerUrl: string
  studyInstanceUID?: string
  selective?: SelectiveScope
}

/** Pages of studies read per patient, up to 1000 studies. */
const STUDY_LOOKUP_PAGES = 10
const CACHE_TTL_MS = 60_000
const MAX_CACHED = 5_000

const cache = new TenantMap<{ uids: string[]; expiresAt: number }>()

export function clearSharedStudiesCache(): void {
  cache.clear()
}

/** The patient's DICOM studies as their ImagingStudies name them, kept to what the share covers; null when the lookup failed. */
export async function patientStudyUids(share: ShareImaging, deps: ServiceLookupDeps = serviceLookupDeps): Promise<string[] | null> {
  try {
    const token = await deps.token()
    const shared = { patientId: share.patientId, serverUrl: share.fhirServerUrl }
    const query = new URLSearchParams({ patient: `Patient/${share.patientId}`, _count: String(UPSTREAM_PAGE_SIZE) })
    const uids: string[] = []
    let url: string | null = `${share.fhirServerUrl}/ImagingStudy?${query}`
    for (let page = 0; url && page < STUDY_LOOKUP_PAGES; page++) {
      const resp = await deps.fetch(url, { headers: { accept: 'application/fhir+json', authorization: `Bearer ${token}` } })
      if (!resp.ok) {
        logger.auth.warn('Shared patient studies could not be listed', { status: resp.status })
        return null
      }
      const body: unknown = await resp.json()
      const screened = screenSharedPatientAnswer(body, shared)
      uids.push(...studyUidsOf(share.selective ? applySelectiveFilter(screened.body, share.selective).body : screened.body))
      url = nextPageUrl(body, share.fhirServerUrl)
    }
    return share.studyInstanceUID ? uids.filter((uid) => uid === share.studyInstanceUID) : uids
  } catch (error) {
    logger.auth.warn('Shared patient studies could not be listed', { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** {@link patientStudyUids} for one share link, remembered briefly since a viewer fetches many frames per study. */
export async function sharedStudyUids(shlId: string, share: ShareImaging, deps: ServiceLookupDeps = serviceLookupDeps): Promise<string[] | null> {
  const cached = cache.get(shlId)
  if (cached && cached.expiresAt > Date.now()) return cached.uids
  const uids = await patientStudyUids(share, deps)
  if (uids === null) return null
  if (cache.size >= MAX_CACHED) cache.clear()
  cache.set(shlId, { uids, expiresAt: Date.now() + CACHE_TTL_MS })
  return uids
}

export interface ShareFiling {
  /** The studies the share holds. */
  studies: readonly string[]
  /** A study-scoped share files into its own study only. */
  studyScoped: boolean
  fhirServerUrl: string
}

/** A share files imaging into a study it holds, or, sharing the whole record, into a study no ImagingStudy names yet. */
export async function shareFilingRefusal(studyUid: string | null, share: ShareFiling, deps: ServiceLookupDeps = serviceLookupDeps): Promise<Refusal | null> {
  const outside = refusal('This link may only add imaging to the patient and studies it shares.')
  if (!studyUid) return outside
  const held = share.studies.includes(studyUid)
  if (!held && share.studyScoped) return outside
  const filing = await studyFiling(held ? 'readable' : 'unreadable', () => studyFiled(share.fhirServerUrl, studyUid, deps))
  if (filing === 'unverifiable') return refusal('Whether this study may be added to could not be checked right now.', 'upstream_error', 503)
  return filing === 'refused' ? outside : null
}
