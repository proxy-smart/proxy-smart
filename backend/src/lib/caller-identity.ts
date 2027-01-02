// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Who a validated token speaks for in the FHIR data: the Patient record that is their own
 * (directly or through their Person links) and whether they act as a practitioner.
 */

import { getDefaultFhirServer } from './fhir-server-store'
import { actingRelative, normalizeFhirUser, resolveTokenPatientIdViaPerson } from './patient-context'
import { relationTo } from './related-person'
import { upstreamFetch } from './upstream-fetch'
import { resolveFhirUserForClient } from './consent/person-resolver'
import { optionalString } from './type-guards'

export interface FhirServerRef {
  url: string
  identifier: string
}

export interface CallerIdentityDeps {
  server: () => Promise<FhirServerRef | null>
  ownPatientId: (caller: Record<string, unknown>, server: FhirServerRef, authHeader: string) => Promise<string | null>
  practitionerOf: (fhirUser: string, server: FhirServerRef, authHeader: string) => Promise<string | undefined>
  /** The patient a RelatedPerson still acts for. */
  relatedPatientId: (relative: string, server: FhirServerRef, authHeader: string) => Promise<string | null>
}

export interface CallerIdentity {
  patientId: string | null
  practitioner: boolean
}

export const defaultCallerIdentityDeps: CallerIdentityDeps = {
  server: getDefaultFhirServer,
  ownPatientId: resolveTokenPatientIdViaPerson,
  practitionerOf: (fhirUser, server, authHeader) =>
    resolveFhirUserForClient(fhirUser, false, server.url, server.identifier, authHeader),
  relatedPatientId: async (relative, server, authHeader) => {
    const relation = await relationTo({ serverUrl: server.url, serverName: server.identifier, authHeader, upstreamFetch }, relative)
    return relation.status === 'acts-for' ? relation.patientId : null
  },
}

/** A FHIR reference or bare id reduced to the bare id. */
export function bareId(reference: string): string {
  const normalized = normalizeFhirUser(reference)
  return normalized.includes('/') ? normalized.slice(normalized.indexOf('/') + 1) : normalized
}

export async function resolveCallerIdentity(
  caller: Record<string, unknown>,
  authHeader: string,
  deps: CallerIdentityDeps = defaultCallerIdentityDeps,
): Promise<CallerIdentity> {
  const server = await deps.server()
  if (!server) return { patientId: null, practitioner: false }

  const relative = await actingRelative(caller)
  if (relative) return { patientId: await deps.relatedPatientId(relative, server, authHeader), practitioner: false }
  const patientId = await deps.ownPatientId(caller, server, authHeader)
  const fhirUser = optionalString(caller.fhirUser)
  if (!fhirUser) return { patientId, practitioner: false }

  const normalized = normalizeFhirUser(fhirUser)
  if (normalized.startsWith('Practitioner/') || normalized.startsWith('PractitionerRole/')) {
    return { patientId, practitioner: true }
  }
  const practitioner = normalized.startsWith('Person/') && Boolean(await deps.practitionerOf(fhirUser, server, authHeader))
  return { patientId, practitioner }
}
