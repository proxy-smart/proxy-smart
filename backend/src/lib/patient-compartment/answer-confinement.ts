// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { literalReferenceTarget } from '@proxy-smart/guards'
import type { ScreenedAnswer } from '../consent/screen-answer'
import { refusal } from '../access-decision'
import { operationOutcome } from '../fhir-operation-outcome'
import { asArray, collectReferences } from '../fhir-references'
import { isRecord } from '../type-guards'
import {
  PATIENT_COMPARTMENT, PATIENT_LINKED, confinedBySecurityContext, containedTarget, patientCompartmentVerdict, valuesAt,
  type CompartmentMembership,
} from './definition'

export interface AnswerConfinement {
  patientId: string
  reaches: boolean
}

type Standing = 'own' | 'other' | 'unnamed'
type Resource = Record<string, unknown>

const PATIENT = 'Patient'
const DEEP = 32
const SEARCHSET = 'searchset'
const RESULT_BUNDLES: ReadonlySet<unknown> = new Set([SEARCHSET, 'history'])
const SHARED_TYPES: ReadonlySet<string> = new Set(['Group', 'Schedule'])

const OUTSIDE = refusal('This answer holds records outside the patient this token is confined to.')

const NOT_CONFINABLE: ScreenedAnswer = {
  status: 406,
  body: operationOutcome('not-supported', 'This answer is checked against the patient the token is confined to, which needs a FHIR JSON answer. Ask for _format=json.'),
}

function typeOf(resource: Resource): string {
  return typeof resource.resourceType === 'string' ? resource.resourceType : ''
}

function labelOf(resource: Resource): string {
  return `${typeOf(resource)}/${String(resource.id)}`
}

function combined(standings: readonly Standing[]): Standing {
  if (standings.includes('other')) return 'other'
  return standings.includes('own') ? 'own' : 'unnamed'
}

function referenceStanding(reference: string, patientId: string, base: string): Standing {
  const target = literalReferenceTarget(reference, base)
  if (target?.type !== PATIENT) return 'unnamed'
  return target.local && target.id === patientId ? 'own' : 'other'
}

function membershipOf(resource: Resource): CompartmentMembership | undefined {
  const type = typeOf(resource)
  return PATIENT_COMPARTMENT.get(type) ?? PATIENT_LINKED.get(type)
}

function memberValues(resource: Resource): Resource[] {
  return (membershipOf(resource)?.member ?? []).flatMap((path) => valuesAt(resource, path)).filter(isRecord)
}

function memberStandings(resource: Resource, patientId: string, base: string): Standing[] {
  return memberValues(resource).map((value): Standing => {
    if (typeof value.reference !== 'string') return 'other'
    if (value.reference.startsWith('#')) {
      const embedded = containedTarget(resource, value.reference)
      return embedded && embedded.resourceType !== PATIENT ? 'unnamed' : 'other'
    }
    return literalReferenceTarget(value.reference, base) ? referenceStanding(value.reference, patientId, base) : 'other'
  })
}

function nestedResources(resource: Resource): Resource[] {
  const parts = [...asArray(resource.entry), ...asArray(resource.parameter)].filter(isRecord)
  return parts.flatMap(function nested(part): Resource[] {
    return [...(isRecord(part.resource) ? [part.resource] : []), ...asArray(part.part).filter(isRecord).flatMap(nested)]
  })
}

export function standingOf(resource: Resource, patientId: string, base: string): Standing {
  const type = typeOf(resource)
  if (type === PATIENT) return resource.id === patientId ? 'own' : 'other'
  if (confinedBySecurityContext(type)) return patientCompartmentVerdict(resource, patientId, base).member ? 'own' : 'other'
  if (type === 'Bundle' || type === 'Parameters') return combined(nestedResources(resource).map((nested) => standingOf(nested, patientId, base)))
  const members = memberStandings(resource, patientId, base)
  if (members.includes('own')) return 'own'
  if (members.includes('other')) return 'other'
  const embedsPatient = asArray(resource.contained).some((entry) => isRecord(entry) && entry.resourceType === PATIENT)
  if (embedsPatient) return 'other'
  return combined(collectReferences(resource, DEEP).map((reference) => referenceStanding(reference, patientId, base)))
}

function matchedStanding(resource: Resource, patientId: string, base: string): Standing {
  if (typeOf(resource) === PATIENT) return resource.id === patientId ? 'own' : 'other'
  const patients = memberValues(resource).flatMap((value) => {
    const target = typeof value.reference === 'string' ? literalReferenceTarget(value.reference, base) : null
    return target?.type === PATIENT ? [target.id] : []
  })
  return patients.length > 0 && !patients.includes(patientId) ? 'other' : 'own'
}

function recordReferences(resource: Resource, base: string): string[] {
  return collectReferences(resource, DEEP).flatMap((reference) => {
    const target = literalReferenceTarget(reference, base)
    return target && PATIENT_COMPARTMENT.has(target.type) && !SHARED_TYPES.has(target.type) ? [`${target.type}/${target.id}`] : []
  })
}

function admissible(resources: ReadonlyArray<{ resource: Resource; matched: boolean }>, confinement: AnswerConfinement, base: string): Set<Resource> {
  const { patientId, reaches } = confinement
  const kept = new Set<Resource>()
  const undecided: Resource[] = []
  for (const { resource, matched } of resources) {
    const trusted = (matched || !reaches) && membershipOf(resource) !== undefined
    const standing = trusted ? matchedStanding(resource, patientId, base) : standingOf(resource, patientId, base)
    if (standing === 'own') kept.add(resource)
    else if (standing === 'unnamed') undecided.push(resource)
  }
  const labels = new Set([...kept].map(labelOf))
  for (let grew = true; grew;) {
    grew = false
    for (const resource of undecided) {
      if (kept.has(resource)) continue
      const records = reaches ? recordReferences(resource, base) : []
      if (records.length > 0 && !records.some((record) => labels.has(record))) continue
      kept.add(resource)
      labels.add(labelOf(resource))
      grew = true
    }
  }
  return kept
}

function isMatch(entry: Resource, requestedType: string | null): boolean {
  const mode = isRecord(entry.search) ? entry.search.mode : undefined
  if (mode !== undefined) return mode === 'match'
  return isRecord(entry.resource) && requestedType !== null && entry.resource.resourceType === requestedType
}

export interface ConfinedAnswer {
  answer: ScreenedAnswer
  removed: number | null
}

export function confineAnswer(answer: ScreenedAnswer, confinement: AnswerConfinement, base: string, searchedType: string | null): ConfinedAnswer {
  const { status, body } = answer
  if (status >= 300 || body === '' || body === null || body === undefined) return { answer, removed: 0 }
  if (!isRecord(body) || typeof body.resourceType !== 'string') {
    return confinement.reaches ? { answer: NOT_CONFINABLE, removed: null } : { answer, removed: 0 }
  }
  if (body.resourceType !== 'Bundle' || !RESULT_BUNDLES.has(body.type)) {
    const kept = admissible([{ resource: body, matched: false }], confinement, base)
    return kept.has(body)
      ? { answer, removed: 0 }
      : { answer: { status: OUTSIDE.status, body: { error: OUTSIDE.error, message: OUTSIDE.message } }, removed: 1 }
  }

  const entries = asArray(body.entry)
  const searched = body.type === SEARCHSET
  const resources = entries.filter(isRecord).flatMap((entry) =>
    (isRecord(entry.resource) ? [{ resource: entry.resource, matched: searched && isMatch(entry, searchedType) }] : []))
  const kept = admissible(resources, confinement, base)
  const entry = entries.filter((item) => !isRecord(item) || !isRecord(item.resource) || kept.has(item.resource))
  if (entry.length === entries.length) return { answer, removed: 0 }
  const { total, ...rest } = body
  const countsAll = resources.some(({ resource, matched }) => matched && !kept.has(resource))
  return {
    answer: { status, body: { ...rest, ...(countsAll || total === undefined ? {} : { total }), entry } },
    removed: entries.length - entry.length,
  }
}
