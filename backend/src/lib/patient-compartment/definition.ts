// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// FHIR R4 Patient CompartmentDefinition: https://hl7.org/fhir/R4/compartmentdefinition-patient.html

import { literalReferenceTarget } from '@proxy-smart/guards'
import { isRecord } from '../type-guards'

const PATIENT = 'Patient'
const BINARY = 'Binary'
const BINARY_CONTEXT = 'securityContext'

export interface CompartmentMembership {
  /** The search parameter that narrows a search of this type to one patient. */
  param: string
  /** The elements that parameter searches: a resource belongs to the patient through these. */
  member: readonly string[]
  /** Every element the CompartmentDefinition names for this type. */
  elements: readonly string[]
  /** Elements naming whoever handles a linked record, who reaches it without the patient's consent. */
  handlers?: readonly string[]
}

/** Per type, the `patient` search parameter where R4 defines one, else the definition's first. */
export const PATIENT_COMPARTMENT: ReadonlyMap<string, CompartmentMembership> = new Map(Object.entries({
  Account: { param: 'patient', member: ['subject'], elements: ['subject'] },
  AdverseEvent: { param: 'subject', member: ['subject'], elements: ['subject'] },
  AllergyIntolerance: { param: 'patient', member: ['patient'], elements: ['patient', 'recorder', 'asserter'] },
  Appointment: { param: 'patient', member: ['participant.actor'], elements: ['participant.actor'] },
  AppointmentResponse: { param: 'patient', member: ['actor'], elements: ['actor'] },
  AuditEvent: { param: 'patient', member: ['agent.who', 'entity.what'], elements: ['agent.who', 'entity.what'] },
  Basic: { param: 'patient', member: ['subject'], elements: ['subject', 'author'] },
  BodyStructure: { param: 'patient', member: ['patient'], elements: ['patient'] },
  CarePlan: { param: 'patient', member: ['subject'], elements: ['subject', 'activity.detail.performer'] },
  CareTeam: { param: 'patient', member: ['subject'], elements: ['subject', 'participant.member'] },
  ChargeItem: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Claim: { param: 'patient', member: ['patient'], elements: ['patient', 'payee.party'] },
  ClaimResponse: { param: 'patient', member: ['patient'], elements: ['patient'] },
  ClinicalImpression: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Communication: { param: 'patient', member: ['subject'], elements: ['subject', 'sender', 'recipient'] },
  CommunicationRequest: { param: 'patient', member: ['subject'], elements: ['subject', 'sender', 'recipient', 'requester'] },
  Composition: { param: 'patient', member: ['subject'], elements: ['subject', 'author', 'attester.party'] },
  Condition: { param: 'patient', member: ['subject'], elements: ['subject', 'asserter'] },
  Consent: { param: 'patient', member: ['patient'], elements: ['patient'] },
  Coverage: { param: 'patient', member: ['beneficiary'], elements: ['policyHolder', 'subscriber', 'beneficiary', 'payor'] },
  CoverageEligibilityRequest: { param: 'patient', member: ['patient'], elements: ['patient'] },
  CoverageEligibilityResponse: { param: 'patient', member: ['patient'], elements: ['patient'] },
  DetectedIssue: { param: 'patient', member: ['patient'], elements: ['patient'] },
  DeviceRequest: { param: 'patient', member: ['subject'], elements: ['subject', 'performer'] },
  DeviceUseStatement: { param: 'patient', member: ['subject'], elements: ['subject'] },
  DiagnosticReport: { param: 'patient', member: ['subject'], elements: ['subject'] },
  DocumentManifest: { param: 'patient', member: ['subject'], elements: ['subject', 'author', 'recipient'] },
  DocumentReference: { param: 'patient', member: ['subject'], elements: ['subject', 'author'] },
  Encounter: { param: 'patient', member: ['subject'], elements: ['subject'] },
  EnrollmentRequest: { param: 'patient', member: ['candidate'], elements: ['candidate'] },
  EpisodeOfCare: { param: 'patient', member: ['patient'], elements: ['patient'] },
  ExplanationOfBenefit: { param: 'patient', member: ['patient'], elements: ['patient', 'payee.party'] },
  FamilyMemberHistory: { param: 'patient', member: ['patient'], elements: ['patient'] },
  Flag: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Goal: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Group: { param: 'member', member: ['member.entity'], elements: ['member.entity'] },
  ImagingStudy: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Immunization: { param: 'patient', member: ['patient'], elements: ['patient'] },
  ImmunizationEvaluation: { param: 'patient', member: ['patient'], elements: ['patient'] },
  ImmunizationRecommendation: { param: 'patient', member: ['patient'], elements: ['patient'] },
  Invoice: { param: 'patient', member: ['subject'], elements: ['subject', 'recipient'] },
  List: { param: 'patient', member: ['subject'], elements: ['subject', 'source'] },
  MeasureReport: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Media: { param: 'patient', member: ['subject'], elements: ['subject'] },
  MedicationAdministration: { param: 'patient', member: ['subject'], elements: ['subject', 'performer.actor'] },
  MedicationDispense: { param: 'patient', member: ['subject'], elements: ['subject', 'receiver'] },
  MedicationRequest: { param: 'patient', member: ['subject'], elements: ['subject'] },
  MedicationStatement: { param: 'patient', member: ['subject'], elements: ['subject'] },
  MolecularSequence: { param: 'patient', member: ['patient'], elements: ['patient'] },
  NutritionOrder: { param: 'patient', member: ['patient'], elements: ['patient'] },
  Observation: { param: 'patient', member: ['subject'], elements: ['subject', 'performer'] },
  Patient: { param: '_id', member: [], elements: ['link.other'] },
  Person: { param: 'patient', member: ['link.target'], elements: ['link.target'] },
  Procedure: { param: 'patient', member: ['subject'], elements: ['subject', 'performer.actor'] },
  Provenance: { param: 'patient', member: ['target'], elements: ['target'] },
  QuestionnaireResponse: { param: 'patient', member: ['subject'], elements: ['subject', 'author'] },
  RelatedPerson: { param: 'patient', member: ['patient'], elements: ['patient'] },
  RequestGroup: { param: 'patient', member: ['subject'], elements: ['subject', 'action.participant'] },
  ResearchSubject: { param: 'patient', member: ['individual'], elements: ['individual'] },
  RiskAssessment: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Schedule: { param: 'actor', member: ['actor'], elements: ['actor'] },
  ServiceRequest: { param: 'patient', member: ['subject'], elements: ['subject', 'performer'] },
  Specimen: { param: 'patient', member: ['subject'], elements: ['subject'] },
  SupplyDelivery: { param: 'patient', member: ['patient'], elements: ['patient'] },
  SupplyRequest: { param: 'subject', member: ['deliverTo'], elements: ['deliverTo'] },
  VisionPrescription: { param: 'patient', member: ['patient'], elements: ['patient'] },
}))

export const PATIENT_LINKED: ReadonlyMap<string, CompartmentMembership> = new Map(Object.entries({
  Contract: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Device: { param: 'patient', member: ['patient'], elements: ['patient'] },
  GuidanceResponse: { param: 'patient', member: ['subject'], elements: ['subject'] },
  Task: { param: 'patient', member: ['for'], elements: ['for'], handlers: ['requester', 'owner'] },
}))

export type CompartmentVerdict = { member: true } | { member: false; reason: string }

export function valuesAt(resource: Record<string, unknown>, path: string): unknown[] {
  let current: unknown[] = [resource]
  for (const step of path.split('.')) {
    current = current.flatMap((value): unknown[] => {
      if (!isRecord(value)) return []
      const next = value[step]
      if (Array.isArray(next)) return next
      return next === undefined ? [] : [next]
    })
  }
  return current
}

/** The search parameter and value that narrow a search of this type to the patient; null for a type no parameter ties to one. */
export function compartmentSearchParam(resourceType: string, patientId: string): [string, string] | null {
  const membership = PATIENT_COMPARTMENT.get(resourceType) ?? PATIENT_LINKED.get(resourceType)
  if (!membership) return null
  return [membership.param, membership.param === '_id' ? patientId : `${PATIENT}/${patientId}`]
}

const PATIENT_FILTERS: ReadonlySet<string> = new Set(['patient', 'subject'])

/** The parameters among `names` that pick whose records a search of this type answers with; none for a type that holds no patient's. */
export function patientFilters(resourceType: string, names: readonly string[]): string[] {
  if (!PATIENT_COMPARTMENT.has(resourceType) && !PATIENT_LINKED.has(resourceType)) return []
  return names.filter((name) => PATIENT_FILTERS.has(name.split(/[:.]/)[0]))
}

/** Top-level elements a write must not change to stay in the compartment it was checked against. */
export function compartmentRootElements(resourceType: string): ReadonlySet<string> {
  if (confinedBySecurityContext(resourceType)) return new Set(['id', BINARY_CONTEXT])
  const paths = PATIENT_COMPARTMENT.get(resourceType)?.elements ?? []
  return new Set(['id', ...paths.map((path) => path.split('.')[0])])
}

/** True for Binary, which R4 leaves out of the CompartmentDefinition and confines through securityContext. */
export function confinedBySecurityContext(resourceType: string): boolean {
  return resourceType === BINARY
}

function securityContextVerdict(resource: Record<string, unknown>, patientId: string, serverUrl: string): CompartmentVerdict {
  const context = resource[BINARY_CONTEXT]
  const reference = isRecord(context) && typeof context.reference === 'string' ? context.reference : null
  const target = reference === null ? null : literalReferenceTarget(reference, serverUrl)
  if (target?.type === PATIENT && target.local && target.id === patientId) return { member: true }
  return { member: false, reason: `A Binary belongs to Patient/${patientId} only through a ${BINARY}.${BINARY_CONTEXT} that references it.` }
}

/** The resource a local `#id` reference names among `contained`, if any. */
export function containedTarget(resource: Record<string, unknown>, reference: string): Record<string, unknown> | undefined {
  const contained = resource.contained
  if (!reference.startsWith('#') || !Array.isArray(contained)) return undefined
  return contained.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === reference.slice(1))
}

/**
 * Belongs to this patient through the type's search parameter, so a search finds it again, and
 * references no other patient through any compartment element. A Patient belongs by id alone,
 * a Binary by its securityContext alone.
 */
export function patientCompartmentVerdict(resource: Record<string, unknown>, patientId: string, serverUrl: string): CompartmentVerdict {
  const type = resource.resourceType
  if (typeof type !== 'string') return { member: false, reason: 'The resource has no resourceType.' }
  if (confinedBySecurityContext(type)) return securityContextVerdict(resource, patientId, serverUrl)
  const membership = PATIENT_COMPARTMENT.get(type)
  if (!membership) return { member: false, reason: `${type} is not in the Patient compartment, so a patient-confined grant cannot write it.` }

  let belongs = type === PATIENT && resource.id === patientId
  for (const path of membership.elements) {
    for (const value of valuesAt(resource, path)) {
      if (!isRecord(value) || value.reference === undefined) continue
      const embedded = typeof value.reference === 'string' ? containedTarget(resource, value.reference) : undefined
      if (embedded && embedded.resourceType !== PATIENT) continue
      if (embedded) return { member: false, reason: `${type}.${path} refers to a contained Patient, not Patient/${patientId}.` }
      const target = typeof value.reference === 'string' ? literalReferenceTarget(value.reference, serverUrl) : null
      if (!target) {
        return { member: false, reason: `${type}.${path} holds a reference that cannot be resolved to a resource on this server.` }
      }
      if (target.type !== PATIENT) continue
      if (!target.local || target.id !== patientId) {
        return { member: false, reason: `${type}.${path} refers to a patient other than Patient/${patientId}.` }
      }
      if (membership.member.includes(path)) belongs = true
    }
  }
  if (belongs) return { member: true }
  const through = membership.member.map((path) => `${type}.${path}`).join(' or ')
  return { member: false, reason: `The ${type} does not belong to Patient/${patientId}${through ? ` through ${through}` : ''}.` }
}

function localPatients(references: readonly unknown[], serverUrl: string): Set<string> {
  const patients = new Set<string>()
  for (const value of references) {
    if (!isRecord(value) || typeof value.reference !== 'string') continue
    const target = literalReferenceTarget(value.reference, serverUrl)
    if (target?.type === PATIENT && target.local) patients.add(target.id)
  }
  return patients
}

/** Every local Patient id a resource belongs to through the compartment: its own id for a Patient, the securityContext for a Binary. */
export function compartmentPatients(resource: Record<string, unknown>, serverUrl: string): string[] {
  const type = resource.resourceType
  if (typeof type !== 'string') return []
  const references = confinedBySecurityContext(type)
    ? [resource[BINARY_CONTEXT]]
    : (PATIENT_COMPARTMENT.get(type)?.elements ?? []).flatMap((path) => valuesAt(resource, path))
  const patients = localPatients(references, serverUrl)
  if (type === PATIENT && typeof resource.id === 'string') patients.add(resource.id)
  return [...patients]
}

/** The patients a record is about: its compartment, or for a type outside it the patients it is linked to, such as Task.for. */
export function recordPatients(resource: Record<string, unknown>, serverUrl: string): string[] {
  const linked = typeof resource.resourceType === 'string' ? PATIENT_LINKED.get(resource.resourceType) : undefined
  if (!linked) return compartmentPatients(resource, serverUrl)
  return [...localPatients(linked.elements.flatMap((path) => valuesAt(resource, path)), serverUrl)]
}

/** Whether a linked record names `handler` (a local `Type/id`) as the one who handles it, as a Task's requester or owner. */
export function handledBy(resource: Record<string, unknown>, handler: string, serverUrl: string): boolean {
  const linked = typeof resource.resourceType === 'string' ? PATIENT_LINKED.get(resource.resourceType) : undefined
  return (linked?.handlers ?? []).flatMap((path) => valuesAt(resource, path)).some((value) => {
    const target = isRecord(value) && typeof value.reference === 'string' ? literalReferenceTarget(value.reference, serverUrl) : null
    return target !== null && target.local && `${target.type}/${target.id}` === handler
  })
}
