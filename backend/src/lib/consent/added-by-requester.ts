// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { recordAddition } from '../fhir-authorship'
import { logger } from '../logger'
import { normalizeFhirUser } from '../patient-context'
import { readProvenance, readVersions } from '../record-attestation/evidence'
import type { ConsentCheckContext } from './types'
import { upstreamFetch } from '../upstream-fetch'

/** Who the proxy recorded as adding this record, by its signed added-by Provenance; undefined when none or unreadable. */
export async function addedBy(resourceType: string, resourceId: string, serverUrl: string, authHeader: string): Promise<string | undefined> {
  const reference = `${resourceType}/${resourceId}`
  const evidence = { serverUrl, authHeader, upstreamFetch }
  try {
    const [versions, provenance] = await Promise.all([
      readVersions(evidence, reference),
      readProvenance(evidence, reference),
    ])
    return (await recordAddition(resourceType, resourceId, versions, provenance))?.adder
  } catch (error) {
    logger.consent.warn('Could not tell who added a record', { reference, error: error instanceof Error ? error.message : String(error) })
    return undefined
  }
}

/** Whether the proxy recorded the signed-in user as the one who added the record this request targets. */
export async function addedByRequester(context: Pick<ConsentCheckContext, 'resourceType' | 'resourceId' | 'fhirUser'>, serverUrl: string, authHeader: string): Promise<boolean> {
  const { resourceType, resourceId, fhirUser } = context
  if (!resourceType || !resourceId || !fhirUser) return false
  return await addedBy(resourceType, resourceId, serverUrl, authHeader) === normalizeFhirUser(fhirUser)
}
