// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Person.link decides whom an account signs in as, so a signed-in user may keep or drop links but never add one.

import { hasPatientCompartmentScope, hasUserLevelScope, parseTokenScopes } from '@proxy-smart/auth'
import { literalReferenceTarget } from '@proxy-smart/guards'
import { refusal, upstreamUnverifiable, type AccessDecision } from '../access-decision'
import { parseFhirPath } from '../fhir-capabilities'
import { fhirUserOfToken, normalizeFhirUser, resolveTokenPatientId } from '../patient-context'
import { patchRefusal } from '../patient-compartment/patch-guard'
import { lookupStored } from '../patient-compartment/stored-resource'
import { isCompartmentWrite, type WriteRequest } from '../patient-compartment/write-confinement'
import type { AccessControlContext } from '../smart-access-control'
import { isRecord, optionalString, parseJson } from '../type-guards'
import { normalizeAssuranceLevel } from './person-resolver'
import { IAL_LEVELS } from './types'

const ALLOW: AccessDecision = { allowed: true }
const LINK_ELEMENTS: ReadonlySet<string> = new Set(['id', 'link'])
const LINKS_ARE_MANAGED = 'The identities a Person links to are set by an administrator or a backend service.'

/** Each linked reference with its assurance level; null when a link cannot be read. */
function linkLevels(person: Record<string, unknown>, serverUrl: string): Map<string, number> | null {
  if (person.link === undefined) return new Map()
  if (!Array.isArray(person.link)) return null
  const levels = new Map<string, number>()
  for (const link of person.link) {
    const reference = isRecord(link) && isRecord(link.target) ? optionalString(link.target.reference) : undefined
    if (!isRecord(link) || !reference) return null
    const target = literalReferenceTarget(reference, serverUrl)
    const key = target?.local ? `${target.type}/${target.id}` : reference
    levels.set(key, Math.max(levels.get(key) ?? 0, IAL_LEVELS[normalizeAssuranceLevel(optionalString(link.assurance))]))
  }
  return levels
}

async function ownIdentities(tokenPayload: Record<string, unknown>, fhirUser: string | undefined): Promise<Map<string, number>> {
  const patientId = await resolveTokenPatientId(tokenPayload)
  const own = [fhirUser && normalizeFhirUser(fhirUser), patientId && `Patient/${patientId}`]
  return new Map(own.flatMap((reference): Array<[string, number]> => (reference ? [[reference, IAL_LEVELS.level1]] : [])))
}

/** Whether this request leaves a Person with no identity, and no assurance, that it did not already have. */
export async function personLinkDecision(ctx: AccessControlContext, write: WriteRequest): Promise<AccessDecision> {
  const { resourceType, resourceId, operationName } = parseFhirPath(ctx.resourcePath, ctx.method)
  if (resourceType !== 'Person' || operationName || ctx.method === 'DELETE' || !isCompartmentWrite(ctx.method, ctx.resourcePath)) return ALLOW
  const fhirUser = await fhirUserOfToken(ctx.tokenPayload)
  const scopes = parseTokenScopes(ctx.tokenPayload)
  if (!fhirUser && !hasPatientCompartmentScope(scopes) && !hasUserLevelScope(scopes)) return ALLOW

  const body = parseJson(write.body)
  if (ctx.method === 'PATCH') {
    const reason = patchRefusal(body, 'Person', LINK_ELEMENTS, 'whom an account signs in as')
    return reason ? refusal(reason) : ALLOW
  }
  const requested = isRecord(body) && body.resourceType === 'Person' ? linkLevels(body, ctx.serverUrl) : null
  if (!requested) return refusal(`A Person is written as JSON whose links each name a reference. ${LINKS_ARE_MANAGED}`)
  if (requested.size === 0) return ALLOW

  const lookup = ctx.method === 'PUT' && resourceId ? await lookupStored(ctx, 'Person', resourceId, 'person link check') : null
  if (lookup?.status === 'unverifiable') return upstreamUnverifiable(`The links of Person/${resourceId} could not be checked upstream.`)
  const permitted = lookup?.status === 'found'
    ? linkLevels(lookup.resource, ctx.serverUrl) ?? new Map<string, number>()
    : await ownIdentities(ctx.tokenPayload, fhirUser)
  const exceeds = [...requested].some(([reference, level]) => level > (permitted.get(reference) ?? 0))
  return exceeds ? refusal(LINKS_ARE_MANAGED) : ALLOW
}
