// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { referenceTarget } from '@proxy-smart/guards'
import { ADDED_BY_POLICY, versionsInOrder, type FhirResource, type RecordAddition } from '../fhir-authorship'
import { asArray, collectReferences } from '../fhir-references'
import { isRecord } from '../type-guards'
import type { RecordEvidence } from './evidence'

const CLINICIAN_TYPES: ReadonlySet<string> = new Set(['Practitioner', 'PractitionerRole', 'Organization'])
const MEMBER_TYPES: ReadonlySet<string> = new Set(['Patient', 'RelatedPerson'])
const VERIFIED_CODES: ReadonlySet<string> = new Set(['confirmed', 'verified'])

/** The elements that name who stands behind a record. */
export const ATTESTING_FIELDS = ['asserter', 'recorder', 'performer', 'requester', 'informationSource', 'author', 'attester', 'verifier'] as const

function refersToType(reference: unknown, types: ReadonlySet<string>): boolean {
  const target = typeof reference === 'string' ? referenceTarget(reference) : null
  return target !== null && types.has(target.type)
}

function verifiedCoding(codings: unknown): boolean {
  return asArray(codings).some((c) => isRecord(c) && typeof c.code === 'string' && VERIFIED_CODES.has(c.code))
}

/** Marked verified, by `verificationStatus` or, for the types without one, by a tag. */
export function isMarkedVerified(resource: FhirResource): boolean {
  return (isRecord(resource.verificationStatus) && verifiedCoding(resource.verificationStatus.coding))
    || (isRecord(resource.meta) && verifiedCoding(resource.meta.tag))
}

function cliniciansNamed(resource: FhirResource): string[] {
  return ATTESTING_FIELDS.flatMap((field) => collectReferences(resource[field])).filter((reference) => refersToType(reference, CLINICIAN_TYPES))
}

/** An agent of a Provenance or AuditEvent is a clinician or acts for one. */
export function clinicianAgent(resource: FhirResource): boolean {
  return asArray(resource.agent).some((agent) => isRecord(agent)
    && [agent.who, agent.onBehalfOf].some((who) => isRecord(who) && refersToType(who.reference, CLINICIAN_TYPES)))
}

export function tracksAuthorship(provenance: FhirResource): boolean {
  return asArray(provenance.policy).includes(ADDED_BY_POLICY)
}

/** A patient, relative or caregiver added it. A Person counts when signed as acting as a Patient: one the proxy could not place may be a clinician. */
export function addedByAMember(addition: RecordAddition | undefined): boolean {
  return refersToType(addition?.adder, MEMBER_TYPES) || refersToType(addition?.actedAs, MEMBER_TYPES)
}

/** Marked verified here: a mark a member's record came with, as an import's does, is its source's word until taken off and set again. */
function verifiedHere(versions: FhirResource[], addition: RecordAddition | undefined): boolean {
  const verified = versionsInOrder(versions).map(isMarkedVerified)
  const from = addedByAMember(addition) ? verified.indexOf(false) : 0
  return from !== -1 && verified.slice(from).includes(true)
}

/** A clinician stands behind the record: a version or a Provenance names one, or it was marked verified here. */
export function isAttested({ versions, provenance }: RecordEvidence, addition: RecordAddition | undefined): boolean {
  return versions.some((version) => cliniciansNamed(version).length > 0) || provenance.some(clinicianAgent) || verifiedHere(versions, addition)
}

/** As `isAttested`, except that a clinician whom a member's own entry already named when they added it has attested nothing. */
export function isAttestedSinceAdded(evidence: RecordEvidence, addition: RecordAddition | undefined): boolean {
  if (!addedByAMember(addition)) return isAttested(evidence, addition)
  const [created, ...later] = versionsInOrder(evidence.versions)
  const named = new Set(created ? cliniciansNamed(created) : [])
  return evidence.provenance.some(clinicianAgent)
    || verifiedHere(evidence.versions, addition)
    || later.some((version) => cliniciansNamed(version).some((clinician) => !named.has(clinician)))
}
