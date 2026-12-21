// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { ConsentProvision, ConsentProvisionActor, Period } from 'fhir/r4'
import { isValidConsentAddActionVSCode } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ConsentAddActionVS'
import { isValidConsentChangeActionVSCode } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ConsentChangeActionVS'
import { isValidConsentReadActionVSCode } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ConsentReadActionVS'
import { literalReferenceTarget } from '@proxy-smart/guards'
import { normalizeFhirUser } from '../patient-context'
import type { ConsentDecision, ConsentR4, FhirConsent } from './types'

export type ConsentOperation = 'read' | 'add' | 'change'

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

/** A date-only or partial bound spans its whole day, month or year, as the consent portal writes it. */
export function periodCovers(period: Period | undefined, now: number = Date.now()): PeriodState {
  if (!period) return 'covers'
  const start = period.start === undefined ? -Infinity : boundInstant(period.start, 'start')
  const end = period.end === undefined ? Infinity : boundInstant(period.end, 'end')
  if (Number.isNaN(start) || Number.isNaN(end)) return 'invalid'
  return now >= start && now <= end ? 'covers' : 'outside'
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

function coversClass(rule: ConsentProvision, resourceType: string | null, effective: ConsentDecision | undefined): boolean {
  const classes = rule.class ?? []
  if (classes.length === 0) return true
  if (!resourceType) return effective === 'deny'
  return classes.some((resourceClass) => resourceClass.code === resourceType)
}

function coversAction(rule: ConsentProvision, operation: ConsentOperation): boolean {
  const actions = rule.action ?? []
  if (actions.length === 0) return true
  const covers = OPERATION_ACTIONS[operation]
  return actions.some((concept) => (concept.coding ?? []).some((coding) =>
    coding.code !== undefined && covers(coding.code, coding.system || undefined)))
}

const UNEVALUATED_RESTRICTIONS = ['purpose', 'data', 'dataPeriod', 'securityLabel', 'code'] as const

/** Whether a rule narrows itself by an element the engine does not evaluate, so a permit there cannot be honoured as written. */
export function narrowsUnevaluated(rule: ConsentProvision): boolean {
  return UNEVALUATED_RESTRICTIONS.some((element) => {
    const value = rule[element]
    return Array.isArray(value) ? value.length > 0 : value !== undefined
  })
}

function ruleOutcome(
  rule: ConsentProvision,
  request: ConsentRequest,
  now: number,
  inherited: ConsentDecision | undefined,
  named: boolean,
  narrowed: boolean,
): ConsentDecision | null {
  const period = periodCovers(rule.period, now)
  if (period === 'invalid') return 'deny'
  const effective = rule.type ?? inherited
  if (period === 'outside' || !coversClass(rule, request.resourceType, effective) || !coversAction(rule, request.operation)) return null
  const actors = rule.actor ?? []
  if (actors.length > 0 && !actors.some((actor) => namesRequester(actor, request))) return null
  const isNamed = named || actors.length > 0
  const isNarrowed = narrowed || narrowsUnevaluated(rule)
  const nested = (rule.provision ?? []).map((child) => ruleOutcome(child, request, now, effective, isNamed, isNarrowed))
  if (nested.includes('deny')) return 'deny'
  if (nested.includes('permit')) return 'permit'
  if (effective === 'permit' && (!isNamed || isNarrowed)) return null
  return effective ?? null
}

export function isR4Consent(consent: FhirConsent): consent is ConsentR4 {
  return !('decision' in consent) && !('except' in consent) && !('provision' in consent && Array.isArray(consent.provision))
}

/**
 * What one Consent says about this request: a deny anywhere on the matching path wins, a permit needs an actor naming
 * the requester, and a permit on a path narrowed by an element the engine does not evaluate grants nothing.
 */
export function consentRuling(consent: FhirConsent, request: ConsentRequest, now: number = Date.now()): ConsentDecision | null {
  if (consent.status !== 'active') return null
  if (!isR4Consent(consent)) return 'deny'
  if (!consent.provision) return null
  return ruleOutcome(consent.provision, request, now, undefined, false, false)
}

function provisionNamesOrganization(rule: ConsentProvision, serverUrl: string, clientId: string): boolean {
  const named = (rule.actor ?? []).some((actor) => {
    const target = actor.reference.reference ? literalReferenceTarget(actor.reference.reference, serverUrl) : null
    return target?.type === 'Organization' && target.local && target.id !== clientId
  })
  return named || (rule.provision ?? []).some((child) => provisionNamesOrganization(child, serverUrl, clientId))
}

/**
 * Whether an active consent names an Organization other than the client itself, the only case in which
 * whom the requester acts for decides anything.
 */
export function namesAnOrganization(consents: readonly FhirConsent[], serverUrl: string, clientId: string): boolean {
  return consents.some((consent) => consent.status === 'active' && isR4Consent(consent) && consent.provision !== undefined
    && provisionNamesOrganization(consent.provision, serverUrl, clientId))
}
