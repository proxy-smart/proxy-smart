// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { ConsentProvision, ConsentProvisionActor, ConsentProvisionData, Period } from 'fhir/r4'
import { isValidConsentAddActionVSCode } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ConsentAddActionVS'
import { isValidConsentChangeActionVSCode } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ConsentChangeActionVS'
import { isValidConsentReadActionVSCode } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ConsentReadActionVS'
import { getShareConsentActorRoleVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentActorRoleVS'
import { literalReferenceTarget } from '@proxy-smart/guards'
import { normalizeFhirUser } from '../patient-context'
import type { ConsentDecision, ConsentR4, FhirConsent } from './types'

export type ConsentOperation = 'read' | 'add' | 'change'

/** A ruling that holds for some records only, so it can be settled only record by record. */
export type ConsentRuling = ConsentDecision | 'per-record'

export interface Span {
  start: number
  end: number
}

/** What a rule narrowed by `class`, `data` or `dataPeriod` is evaluated against: one record, its type, its references and its author. */
export interface ConsentRecord {
  type: string
  reference: string
  /** When the record was authored, or null when its type has no single date for that. */
  authored: Span | null
  /** Every local `Type/id` the record refers to. */
  related: ReadonlySet<string>
  /** Who added it, as the signed added-by Provenance shows; null when that is not known. */
  author: string | null
}

export interface ConsentRequest {
  clientId: string
  fhirUser: string | null
  /** The Practitioner or PractitionerRole the login acts as, followed through a Person; null for anyone else. */
  practitioner: string | null
  /** FHIR Organization ids the signed-in practitioner is a member of; empty for anyone else. */
  organizations: ReadonlySet<string>
  resourceType: string | null
  operation: ConsentOperation
  serverUrl: string
  /** The record a read returned, once known; until then a rule narrowed by data or dataPeriod, or by class on a read of several types, can only rule per record. */
  record?: ConsentRecord
}

export type PeriodState = 'covers' | 'outside' | 'invalid'

const PARTIAL_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/
const CLIENT_ACTOR_TYPES: ReadonlySet<string> = new Set(['Device', 'Organization'])
const OPERATION_ACTIONS: Readonly<Record<ConsentOperation, (code: string, system?: string) => boolean>> = {
  read: isValidConsentReadActionVSCode,
  add: isValidConsentAddActionVSCode,
  change: isValidConsentChangeActionVSCode,
}

function boundInstant(value: string, edge: 'start' | 'end'): number {
  const partial = PARTIAL_DATE.exec(value)
  if (!partial) return value.includes('T') ? Date.parse(value) : Number.NaN
  const year = Number(partial[1])
  const month = partial[2] ? Number(partial[2]) : edge === 'start' ? 1 : 12
  if (month < 1 || month > 12) return Number.NaN
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const day = partial[3] ? Number(partial[3]) : edge === 'start' ? 1 : daysInMonth
  if (day < 1 || day > daysInMonth) return Number.NaN
  return edge === 'start' ? Date.UTC(year, month - 1, day) : Date.UTC(year, month - 1, day, 23, 59, 59, 999)
}

/** The instants a period spans, an open bound as infinity; null when a bound is not a valid FHIR date. */
export function periodSpan(period: Period): Span | null {
  const start = period.start === undefined ? -Infinity : boundInstant(period.start, 'start')
  const end = period.end === undefined ? Infinity : boundInstant(period.end, 'end')
  return Number.isNaN(start) || Number.isNaN(end) ? null : { start, end }
}

/** A date-only or partial bound spans its whole day, month or year, as the consent portal writes it. */
export function periodCovers(period: Period | undefined, now: number = Date.now()): PeriodState {
  if (!period) return 'covers'
  const span = periodSpan(period)
  if (!span) return 'invalid'
  return now >= span.start && now <= span.end ? 'covers' : 'outside'
}

/** Searches and operations read; a POST adds a record, and PUT, PATCH and DELETE change one. */
export function consentOperation(method: string, resourcePath: string): ConsentOperation {
  const verb = method.toUpperCase()
  if (verb === 'GET' || verb === 'HEAD' || resourcePath.includes('_search') || resourcePath.includes('$')) return 'read'
  return verb === 'POST' ? 'add' : 'change'
}

function namesRequester(actor: ConsentProvisionActor, request: ConsentRequest): boolean {
  const { reference, identifier } = actor.reference
  if (identifier?.value !== undefined && identifier.value === request.clientId) return true
  const target = reference ? literalReferenceTarget(reference, request.serverUrl) : null
  if (!target) return false
  if (CLIENT_ACTOR_TYPES.has(target.type) && target.id === request.clientId) return true
  if (target.type === 'Organization') return target.local && request.organizations.has(target.id)
  if (CLIENT_ACTOR_TYPES.has(target.type) || !target.local) return false
  const named = `${target.type}/${target.id}`
  return [request.fhirUser, request.practitioner].some((user) => user !== null && normalizeFhirUser(user) === named)
}

type ClassFit = 'covers' | 'misses' | 'per-record'

/** A read that can return several types is settled record by record; any other request of no single type meets only a deny. */
function classFit(rule: ConsentProvision, request: ConsentRequest, effective: ConsentDecision | undefined): ClassFit {
  const classes = rule.class ?? []
  if (classes.length === 0) return 'covers'
  const resourceType = request.record?.type ?? request.resourceType
  if (resourceType) return classes.some((resourceClass) => resourceClass.code === resourceType) ? 'covers' : 'misses'
  if (request.operation === 'read') return 'per-record'
  return effective === 'deny' ? 'covers' : 'misses'
}

function coversAction(rule: ConsentProvision, operation: ConsentOperation): boolean {
  const actions = rule.action ?? []
  if (actions.length === 0) return true
  const covers = OPERATION_ACTIONS[operation]
  return actions.some((concept) => (concept.coding ?? []).some((coding) =>
    coding.code !== undefined && covers(coding.code, coding.system || undefined)))
}

const UNEVALUATED_RESTRICTIONS = ['purpose', 'securityLabel', 'code'] as const
const RECIPIENT_ROLE = getShareConsentActorRoleVSConcept('IRCP')

interface RecordFit {
  misses: boolean
  unevaluable: boolean
  needsRecord: boolean
}

interface RulePath {
  nested: boolean
  named: boolean
  narrowed: boolean
  perRecord: boolean
}

type DataFit = 'fits' | 'misses' | 'unknown'

/** Whether a rule narrows itself by an element the engine does not evaluate, so a permit there cannot be honoured as written. */
export function narrowsUnevaluated(rule: ConsentProvision): boolean {
  return UNEVALUATED_RESTRICTIONS.some((element) => (rule[element] ?? []).length > 0)
}

/** A permit holds for records authored wholly inside its window; a deny reaches any record that overlaps it. */
function dataPeriodFit(window: Period, record: ConsentRecord, effective: ConsentDecision | undefined): DataFit {
  const span = periodSpan(window)
  if (!span || !record.authored) return 'unknown'
  const { start, end } = record.authored
  const fits = effective === 'deny' ? start <= span.end && end >= span.start : start >= span.start && end <= span.end
  return fits ? 'fits' : 'misses'
}

function dataFit(data: ConsentProvisionData, record: ConsentRecord, serverUrl: string): DataFit {
  const target = data.reference.reference ? literalReferenceTarget(data.reference.reference, serverUrl) : null
  if (!target?.local) return 'unknown'
  const named = `${target.type}/${target.id}`
  switch (data.meaning) {
    case 'instance': return record.reference === named ? 'fits' : 'misses'
    case 'related': return record.related.has(named) ? 'fits' : 'misses'
    case 'authoredby': return record.author === null ? 'unknown' : record.author === named ? 'fits' : 'misses'
    default: return 'unknown'
  }
}

function anyFit(fits: readonly DataFit[]): DataFit {
  if (fits.includes('fits')) return 'fits'
  return fits.includes('unknown') ? 'unknown' : 'misses'
}

function recordFit(rule: ConsentProvision, request: ConsentRequest, effective: ConsentDecision | undefined): RecordFit {
  const data = rule.data ?? []
  const unevaluable = narrowsUnevaluated(rule)
  if (!rule.dataPeriod && data.length === 0) return { misses: false, unevaluable, needsRecord: false }
  const { record } = request
  if (!record) return { misses: false, unevaluable, needsRecord: true }
  const fits = [
    ...(rule.dataPeriod ? [dataPeriodFit(rule.dataPeriod, record, effective)] : []),
    ...(data.length > 0 ? [anyFit(data.map((entry) => dataFit(entry, record, request.serverUrl)))] : []),
  ]
  return { misses: fits.includes('misses'), unevaluable: unevaluable || fits.includes('unknown'), needsRecord: false }
}

function ruleOutcome(
  rule: ConsentProvision,
  request: ConsentRequest,
  now: number,
  inherited: ConsentDecision | undefined,
  path: RulePath,
): ConsentRuling | null {
  const period = periodCovers(rule.period, now)
  if (period === 'invalid') return 'deny'
  const effective = rule.type ?? inherited
  const classes = classFit(rule, request, effective)
  if (period === 'outside' || classes === 'misses' || !coversAction(rule, request.operation)) return null
  const fit = recordFit(rule, request, effective)
  if (fit.misses) return null
  const actors = rule.actor ?? []
  if (actors.length > 0 && !actors.some((actor) => namesRequester(actor, request))) return null
  const here: RulePath = {
    nested: true,
    named: path.named || actors.length > 0,
    narrowed: path.narrowed || fit.unevaluable,
    perRecord: path.perRecord || fit.needsRecord || classes === 'per-record',
  }
  const nested = (rule.provision ?? []).map((child) => ruleOutcome(child, request, now, effective, here))
  if (nested.includes('deny')) return 'deny'
  if (nested.includes('per-record')) return 'per-record'
  if (nested.includes('permit')) return 'permit'
  if (effective === 'permit') return !here.named || here.narrowed ? null : here.perRecord ? 'per-record' : 'permit'
  if (effective !== 'deny' || grantsOnlyItsExceptions(rule, path)) return null
  return here.perRecord ? 'per-record' : 'deny'
}

/** A base deny scoped to its recipients with exceptions beneath it, as PCF states a grant: it vetoes no other consent's permit. */
function grantsOnlyItsExceptions(rule: ConsentProvision, path: RulePath): boolean {
  return !path.nested && (rule.actor ?? []).length > 0 && (rule.provision ?? []).length > 0
}

export function isR4Consent(consent: FhirConsent): consent is ConsentR4 {
  return !('decision' in consent) && !('except' in consent) && !('provision' in consent && Array.isArray(consent.provision))
}

/** PCF Intermediate: a typed base rule without action or class, its actors information recipients, every exception typed. */
export function isPcfProvision(rule: ConsentProvision): boolean {
  return rule.type !== undefined
    && (rule.action ?? []).length === 0
    && (rule.class ?? []).length === 0
    && (rule.actor ?? []).every((actor) => (actor.role.coding ?? []).some((coding) =>
      coding.system === RECIPIENT_ROLE.system && coding.code === RECIPIENT_ROLE.code))
    && (rule.provision ?? []).every((child) => child.type !== undefined)
}

/** How a Consent's rule tree reads whatever its shape; the engine applies it only to PCF Consents, the PCF mapper to stored ones. */
export function ruleTreeRuling(consent: ConsentR4, request: ConsentRequest, now: number = Date.now()): ConsentRuling | null {
  if (consent.status !== 'active' || !consent.provision) return null
  return ruleOutcome(consent.provision, request, now, undefined, { nested: false, named: false, narrowed: false, perRecord: false })
}

/**
 * What one Consent says about this request: a deny anywhere on the matching path wins, save a base deny that only
 * bounds its own recipients' exceptions, a permit needs an actor naming the requester, a permit on a path narrowed by
 * an element the engine does not evaluate grants nothing, and a rule narrowed by data or dataPeriod rules per record
 * until the request carries one. An active Consent not in the PCF shape denies.
 */
export function consentRuling(consent: FhirConsent, request: ConsentRequest, now: number = Date.now()): ConsentRuling | null {
  if (consent.status !== 'active') return null
  if (!isR4Consent(consent)) return 'deny'
  if (consent.provision && !isPcfProvision(consent.provision)) return 'deny'
  return ruleTreeRuling(consent, request, now)
}

const RULING_PRECEDENCE: readonly ConsentRuling[] = ['deny', 'per-record', 'permit']

/** Among several rulings any deny wins, then a per-record ruling, then a permit. */
export function strongestRuling(rulings: readonly (ConsentRuling | null)[]): ConsentRuling | null {
  return RULING_PRECEDENCE.find((ruling) => rulings.includes(ruling)) ?? null
}

/** The consent that decides a request among several, by the strongest ruling. */
export function decidingConsent(
  consents: readonly FhirConsent[],
  request: ConsentRequest,
  now: number = Date.now(),
): { consent: FhirConsent; ruling: ConsentRuling } | undefined {
  const rulings = consents.map((consent) => ({ consent, ruling: consentRuling(consent, request, now) }))
  const ruling = strongestRuling(rulings.map((entry) => entry.ruling))
  const deciding = ruling && rulings.find((entry) => entry.ruling === ruling)
  return ruling && deciding ? { consent: deciding.consent, ruling } : undefined
}

function someProvision(consents: readonly FhirConsent[], matches: (rule: ConsentProvision) => boolean): boolean {
  const walk = (rule: ConsentProvision): boolean => matches(rule) || (rule.provision ?? []).some(walk)
  return consents.some((consent) => consent.status === 'active' && isR4Consent(consent) && consent.provision !== undefined
    && walk(consent.provision))
}

/**
 * Whether an active consent names an Organization other than the client itself, the only case in which
 * whom the requester acts for decides anything.
 */
export function namesAnOrganization(consents: readonly FhirConsent[], serverUrl: string, clientId: string): boolean {
  return someProvision(consents, (rule) => (rule.actor ?? []).some((actor) => {
    const target = actor.reference.reference ? literalReferenceTarget(actor.reference.reference, serverUrl) : null
    return target?.type === 'Organization' && target.local && target.id !== clientId
  }))
}

/** Whether an active consent narrows a rule to the records someone authored, the only case in which a record's author is looked up. */
export function namesAnAuthor(consents: readonly FhirConsent[]): boolean {
  return someProvision(consents, (rule) => (rule.data ?? []).some((data) => data.meaning === 'authoredby'))
}
