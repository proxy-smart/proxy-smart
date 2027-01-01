// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isDeepStrictEqual } from 'util'
import type { FhirResource } from '../fhir-authorship'
import { asArray } from '../fhir-references'
import { isRecord, parseJsonRecord } from '../type-guards'
import { ATTESTING_FIELDS, isMarkedVerified } from './attestation'

/** Holds, as JSON, the record as it stood before a patient's edit, until a clinician approves that edit. */
export const ORIGINAL_SNAPSHOT_URL = 'http://proxy-smart.com/fhir/StructureDefinition/original-snapshot'

function snapshotOf(resource: FhirResource): FhirResource | undefined {
  const held = asArray(resource.extension).filter((e) => isRecord(e) && e.url === ORIGINAL_SNAPSHOT_URL)
  const [snapshot] = held
  if (held.length !== 1 || !isRecord(snapshot) || typeof snapshot.valueString !== 'string') return undefined
  return parseJsonRecord(snapshot.valueString) ?? undefined
}

function sameContent(a: FhirResource, b: FhirResource): boolean {
  const { meta: _a, ...left } = a
  const { meta: _b, ...right } = b
  return isDeepStrictEqual(left, right)
}

const securityOf = (resource: FhirResource) => asArray(isRecord(resource.meta) ? resource.meta.security : undefined)

/**
 * Whether a patient's change to an attested record leaves the attested content in view: it takes an edit
 * back, or it is unverified, credits the same people and carries the record as it stood before the edit.
 */
export function keepsOriginal(stored: FhirResource, proposed: FhirResource): boolean {
  if (!isDeepStrictEqual(securityOf(stored), securityOf(proposed))) return false
  const original = snapshotOf(stored)
  if (original && sameContent(original, proposed)) return true
  const carried = snapshotOf(proposed)
  return carried !== undefined
    && !isMarkedVerified(proposed)
    && sameContent(original ?? stored, carried)
    && ATTESTING_FIELDS.every((field) => isDeepStrictEqual(stored[field], proposed[field]))
}
