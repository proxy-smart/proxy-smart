// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { upstreamFhirQuery } from '../fhir-upstream-query'
import { compartmentPatients } from './definition'
import { isRecord } from '../type-guards'
import type { AccessControlContext } from '../smart-access-control'

export type StoredLookup =
  | { status: 'found'; resource: Record<string, unknown> }
  | { status: 'absent' }
  | { status: 'unverifiable' }

/** The entry of an `_id` search answer that is `resourceType/id` itself; entries of anything else prove nothing. */
function storedIn(bundle: Record<string, unknown>, resourceType: string, id: string): StoredLookup {
  const entries = Array.isArray(bundle.entry) ? bundle.entry : []
  for (const entry of entries) {
    if (isRecord(entry) && isRecord(entry.resource) && entry.resource.resourceType === resourceType && entry.resource.id === id) {
      return { status: 'found', resource: entry.resource }
    }
  }
  return entries.length === 0 ? { status: 'absent' } : { status: 'unverifiable' }
}

/** The resource stored under `resourceType/id`, looked up by `_id` so every type, Binary included, answers in JSON. */
export async function lookupStored(ctx: AccessControlContext, resourceType: string, id: string, description: string, params = ''): Promise<StoredLookup> {
  const url = `${ctx.serverUrl}/${resourceType}?_id=${encodeURIComponent(id)}${params}&_format=json`
  const bundle = await upstreamFhirQuery(ctx, url, description)
  return bundle === null ? { status: 'unverifiable' } : storedIn(bundle, resourceType, id)
}

/** The patients whose compartment the stored record is in; null when it could not be read. */
export async function storedPatients(ctx: AccessControlContext, resourceType: string, id: string, description: string): Promise<string[] | null> {
  const stored = await lookupStored(ctx, resourceType, id, description)
  if (stored.status === 'unverifiable') return null
  return stored.status === 'found' ? compartmentPatients(stored.resource, ctx.serverUrl) : []
}
