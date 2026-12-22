// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { getFhirUserResourceType } from '@proxy-smart/auth'
import { literalReferenceTarget } from '@proxy-smart/guards'
import { collectReferences } from '../fhir-references'
import { isRecord } from '../type-guards'
import { periodSpan, type ConsentRecord, type Span } from './provision-rules'

/** Per type, the elements that date when a record was authored, most specific first. */
const AUTHORED_AT: Readonly<Record<string, readonly string[]>> = {
  AllergyIntolerance: ['recordedDate'],
  CarePlan: ['created'],
  Claim: ['created'],
  ClinicalImpression: ['date'],
  Communication: ['sent'],
  CommunicationRequest: ['authoredOn'],
  Composition: ['date'],
  Condition: ['recordedDate'],
  Consent: ['dateTime'],
  DeviceRequest: ['authoredOn'],
  DiagnosticReport: ['issued', 'effectiveDateTime', 'effectivePeriod'],
  DocumentReference: ['date'],
  Encounter: ['period'],
  EpisodeOfCare: ['period'],
  ExplanationOfBenefit: ['created'],
  FamilyMemberHistory: ['date'],
  Flag: ['period'],
  ImagingStudy: ['started'],
  Immunization: ['recorded', 'occurrenceDateTime'],
  List: ['date'],
  MedicationAdministration: ['effectiveDateTime', 'effectivePeriod'],
  MedicationDispense: ['whenHandedOver'],
  MedicationRequest: ['authoredOn'],
  MedicationStatement: ['dateAsserted'],
  NutritionOrder: ['dateTime'],
  Observation: ['issued', 'effectiveDateTime', 'effectiveInstant', 'effectivePeriod'],
  Procedure: ['performedDateTime', 'performedPeriod'],
  QuestionnaireResponse: ['authored'],
  RiskAssessment: ['occurrenceDateTime', 'occurrencePeriod'],
  ServiceRequest: ['authoredOn'],
  SupplyRequest: ['authoredOn'],
}

/** Who added a record, looked up only when a consent asks. */
export type RecordAuthor = (resourceType: string, resourceId: string) => Promise<string | undefined>

function spanOf(value: unknown): Span | null {
  if (typeof value === 'string') return periodSpan({ start: value, end: value })
  if (!isRecord(value)) return null
  const { start, end } = value
  if ((start !== undefined && typeof start !== 'string') || (end !== undefined && typeof end !== 'string')) return null
  return start === undefined && end === undefined ? null : periodSpan({ start, end })
}

/** When a record was authored, from the first dating element its type has; null for a type with none, or none set. */
export function authoredSpan(resource: Record<string, unknown>): Span | null {
  const type = typeof resource.resourceType === 'string' ? resource.resourceType : ''
  const element = (AUTHORED_AT[type] ?? []).find((name) => resource[name] !== undefined)
  return element === undefined ? null : spanOf(resource[element])
}

/** The local `Type/id` of every reference in a record, absolute ones resolved against `base`. */
export function relatedRecords(resource: Record<string, unknown>, base: string): Set<string> {
  const related = new Set<string>()
  for (const reference of collectReferences(resource)) {
    const target = literalReferenceTarget(reference, base)
    if (target?.local) related.add(`${target.type}/${target.id}`)
  }
  return related
}

/** What a consent rule narrowed by data or dataPeriod is evaluated against; null for something that is not a stored record. */
export async function consentRecordOf(resource: unknown, base: string, author: RecordAuthor | null): Promise<ConsentRecord | null> {
  if (!isRecord(resource) || typeof resource.resourceType !== 'string' || typeof resource.id !== 'string') return null
  const adder = author ? await author(resource.resourceType, resource.id) : undefined
  return {
    type: resource.resourceType,
    reference: `${resource.resourceType}/${resource.id}`,
    authored: authoredSpan(resource),
    related: relatedRecords(resource, base),
    author: adder && getFhirUserResourceType(adder) !== 'Person' ? adder : null,
  }
}
