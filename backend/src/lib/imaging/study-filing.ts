// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from '../type-guards'
import { logger } from '../logger'
import { upstreamFetch, type UpstreamFetch } from '../upstream-fetch'
import { getServiceAccountToken } from '../service-account'

/** `unverifiable`: the lookup failed, so the answer is neither a grant nor a refusal. */
export type StudyAccess = 'readable' | 'unreadable' | 'unverifiable'

export type StudyFiling = 'admitted' | 'refused' | 'unverifiable'

/** Lookups the proxy makes as its own service account. */
export interface ServiceLookupDeps {
  fetch: UpstreamFetch
  token: () => Promise<string>
}

export const serviceLookupDeps: ServiceLookupDeps = { fetch: upstreamFetch, token: () => getServiceAccountToken() }

/** Whether any ImagingStudy on the server, whoever's, names this study as the DICOMweb proxy finds it; null when the lookup failed. */
export async function studyFiled(fhirServerUrl: string, studyUid: string, deps: ServiceLookupDeps = serviceLookupDeps): Promise<boolean | null> {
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

/** Imaging is filed into a study the caller can already find, or into one no ImagingStudy names yet. */
export async function studyFiling(found: StudyAccess, filed: () => Promise<boolean | null>): Promise<StudyFiling> {
  if (found === 'readable') return 'admitted'
  if (found === 'unverifiable') return 'unverifiable'
  const named = await filed().catch(() => null)
  if (named === null) return 'unverifiable'
  return named ? 'refused' : 'admitted'
}
