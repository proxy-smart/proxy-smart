// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { FhirResource } from '../fhir-authorship'
import { UPSTREAM_PAGE_SIZE, nextPageUrl } from '../fhir-bundle'
import { asArray } from '../fhir-references'
import { accessLookup } from '../fhir-upstream-query'
import { isRecord } from '../type-guards'
import type { UpstreamFetch } from '../upstream-fetch'

const PAGE_LIMIT = 20
const ABSENT_STATUSES: ReadonlySet<number> = new Set([404, 410])

export interface EvidenceContext {
  serverUrl: string
  authHeader: string
  upstreamFetch: UpstreamFetch
}

/** What a record's attestation is judged from: every version it had and every Provenance about it. */
export interface RecordEvidence {
  versions: FhirResource[]
  provenance: FhirResource[]
}

/** The server did not answer, or answered only in part, what an attestation is judged from. */
export class EvidenceUnavailable extends Error {}

/** Every entry of a search or history, across its pages; none when the server does not hold what was asked for. */
export async function readEntries(ctx: EvidenceContext, path: string): Promise<FhirResource[]> {
  const entries: FhirResource[] = []
  let next: string | null = `${ctx.serverUrl}/${path}`
  for (let page = 0; next && page < PAGE_LIMIT; page++) {
    const res = await accessLookup(ctx.upstreamFetch, next, ctx.authHeader)
    if (ABSENT_STATUSES.has(res.status)) return entries
    if (!res.ok) throw new EvidenceUnavailable(`Reading ${path} failed upstream (HTTP ${res.status})`)
    const bundle: unknown = await res.json()
    if (!isRecord(bundle)) throw new EvidenceUnavailable(`Reading ${path} did not answer with a Bundle`)
    entries.push(...asArray(bundle.entry).filter(isRecord))
    next = nextPageUrl(bundle, ctx.serverUrl)
  }
  if (next) throw new EvidenceUnavailable(`Reading ${path} answered more than ${PAGE_LIMIT} pages`)
  return entries
}

export function resourcesOf(entries: FhirResource[]): FhirResource[] {
  return entries.map((entry) => entry.resource).filter(isRecord)
}

export async function readVersions(ctx: EvidenceContext, reference: string): Promise<FhirResource[]> {
  return resourcesOf(await readEntries(ctx, `${reference}/_history?_count=${UPSTREAM_PAGE_SIZE}`))
}

export async function readProvenance(ctx: EvidenceContext, reference: string): Promise<FhirResource[]> {
  return resourcesOf(await readEntries(ctx, `Provenance?target=${encodeURIComponent(reference)}&_count=${UPSTREAM_PAGE_SIZE}`))
}
