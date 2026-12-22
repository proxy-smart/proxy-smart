// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { validateMaxHealthConsent, validateMaxHealthShareConsent } from '@proxy-smart/consent-fhir'
import { getShareConsentActorRoleVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentActorRoleVS'
import { getShareConsentScopeVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentScopeVS'
import { Type, type Static } from '@sinclair/typebox'
import type { Attachment, CodeableConcept, Coding, Consent, ConsentProvision, ConsentProvisionActor, Reference } from 'fhir/r4'
import { getRuntimeConsentConfig } from '../runtime-config'
import { consentRuling, isR4Consent, periodSpan, type ConsentOperation, type ConsentRequest, type ConsentRuling } from './provision-rules'
import { CUSTODIAN_ROLE } from './record-custody'
import { isShareConsent, shareConsentIssuer, SHL_CONSENT_CATEGORY } from './share-consent-terms'
import type { FhirConsent } from './types'

const NARROWING = ['action', 'class', 'data', 'dataPeriod', 'purpose', 'securityLabel', 'code'] as const
const PCF_FORBIDDEN_AT_BASE = ['action', 'class'] as const
const RECIPIENT_ROLE = getShareConsentActorRoleVSConcept('IRCP')
const PRIVACY_SCOPE = getShareConsentScopeVSConcept('patient-privacy')
const OPERATIONS: readonly ConsentOperation[] = ['read', 'add', 'change']
const UNNAMED_TYPE = 'Basic'
const STRANGER: Partial<ConsentRequest> = { clientId: 'no-such-client', fhirUser: 'Practitioner/no-such-practitioner' }
const CLIENT_TYPES: ReadonlySet<string> = new Set(['Device', 'Organization'])

export const LEGACY_SHL_CONSENT_CATEGORY_SYSTEM = 'https://maxhealth.tech/fhir/consent-category'

export const ConsentKindSchema = Type.Object({
  category: Type.Object({ system: Type.String(), code: Type.String() }, { description: 'The category coding that marks a Consent of this kind' }),
  policyUri: Type.Optional(Type.String({ format: 'uri', description: 'policy.uri for a Consent of this kind that names no policy' })),
  sourceTitle: Type.Optional(Type.String({ description: 'sourceAttachment.title for a Consent of this kind that names no source' })),
  document: Type.Optional(Type.Object({
    identifierSystems: Type.Array(Type.String()),
    contentType: Type.String(),
  }, { description: 'sourceAttachment.contentType when the Consent carries an identifier of one of these systems' })),
})

export type ConsentKind = Static<typeof ConsentKindSchema>

export const ConsentKindsSchema = Type.Array(ConsentKindSchema)

/** What the mapper fills in where a Consent states nothing: the share writer's issuer, the privacy policy, and per-kind terms. */
export interface PcfMapperSettings {
  organization: Reference
  sharePolicyUri: string
  privacyPolicyUri: string
  kinds: readonly ConsentKind[]
}

export function pcfMapperSettings(kinds: readonly ConsentKind[] = []): PcfMapperSettings {
  const { organization, policyUri } = shareConsentIssuer()
  return { organization, sharePolicyUri: policyUri, privacyPolicyUri: getRuntimeConsentConfig().privacyPolicyUri, kinds }
}

type Narrowing = Pick<ConsentProvision, (typeof NARROWING)[number]>

export type PcfMapping =
  | { kind: 'current' }
  | { kind: 'ignored'; reason: string }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'rewrite'; consent: Consent; changes: string[] }

class Unsupported extends Error {}

const present = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : value !== undefined)

function isLegacyShareCoding(coding: Coding): boolean {
  return coding.system === LEGACY_SHL_CONSENT_CATEGORY_SYSTEM && coding.code === SHL_CONSENT_CATEGORY.code
}

function codings(consent: Consent): Coding[] {
  return (consent.category ?? []).flatMap((concept) => concept.coding ?? [])
}

export function recodeShareCategory(category: readonly CodeableConcept[]): CodeableConcept[] {
  return category.map((concept) => concept.coding
    ? { ...concept, coding: concept.coding.map((coding) => isLegacyShareCoding(coding) ? { ...coding, system: SHL_CONSENT_CATEGORY.system } : coding) }
    : concept)
}

function narrowingOf(rule: ConsentProvision): Narrowing {
  const { action, class: classes, data, dataPeriod, purpose, securityLabel, code } = rule
  return {
    ...(present(action) && { action }),
    ...(present(classes) && { class: classes }),
    ...(present(data) && { data }),
    ...(dataPeriod && { dataPeriod }),
    ...(present(purpose) && { purpose }),
    ...(present(securityLabel) && { securityLabel }),
    ...(present(code) && { code }),
  }
}

function hasRole(actor: ConsentProvisionActor, role: { system: string; code: string }): boolean {
  return (actor.role.coding ?? []).some((coding) => coding.system === role.system && coding.code === role.code)
}

function uniqueRecipients(actors: readonly ConsentProvisionActor[]): ConsentProvisionActor[] {
  const seen = new Set<string>()
  return actors.map((actor) => ({ ...actor, role: { coding: [{ ...RECIPIENT_ROLE }] } })).filter((actor) => {
    const key = JSON.stringify(actor.reference)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** PCF Intermediate: a typed base rule without action or class, its actors information recipients, every exception typed. */
export function isPcfProvision(rule: ConsentProvision): boolean {
  return rule.type !== undefined
    && PCF_FORBIDDEN_AT_BASE.every((key) => !present(rule[key]))
    && (rule.actor ?? []).every((actor) => hasRole(actor, RECIPIENT_ROLE))
    && (rule.provision ?? []).every((child) => child.type !== undefined)
}

function withPeriod(exception: ConsentProvision, base: ConsentProvision): ConsentProvision {
  const narrows = NARROWING.some((key) => present(exception[key]))
  return narrows && base.period && !exception.period ? { ...exception, period: base.period } : exception
}

function exceptionsOf(base: ConsentProvision, narrowing: Narrowing): ConsentProvision[] {
  const children = base.provision ?? []
  if (base.type === 'permit') return [{ type: 'permit', ...narrowing, ...(children.length ? { provision: children } : {}) }]
  if (base.type === 'deny') throw new Unsupported('a base deny narrowed by action, class or data has no PCF form that decides alike')
  if (children.length === 0) throw new Unsupported('the base rule states no decision and has no exceptions, so it grants nothing')
  return children.map((child) => {
    if (!child.type) throw new Unsupported('a nested rule states no decision')
    if (child.type === 'deny' && Object.keys(narrowing).length > 0) throw new Unsupported('a nested deny beneath a narrowed base rule has no PCF form that decides alike')
    const clash = NARROWING.filter((key) => key in narrowing && present(child[key]))
    if (clash.length > 0) throw new Unsupported(`the base rule and a nested rule both narrow by ${clash.join(', ')}`)
    return { ...child, ...narrowing }
  })
}

function pcfProvision(base: ConsentProvision): { provision: ConsentProvision; changes: string[] } {
  const actors = base.actor ?? []
  if (actors.length === 0) throw new Unsupported('the base rule names no recipient, and a PCF base deny without one refuses everyone')
  const custodians = actors.filter((actor) => hasRole(actor, CUSTODIAN_ROLE))
  const narrowing = narrowingOf(base)
  let exceptions = exceptionsOf(base, narrowing)
  if (custodians.length > 0) {
    if (exceptions.some((exception) => present(exception.actor))) throw new Unsupported('a nested rule names its own actor beside the custodian')
    exceptions = exceptions.map((exception) => ({ ...exception, actor: custodians }))
  }
  exceptions = exceptions.map((exception) => withPeriod(exception, base))
  const bare = exceptions.every((exception) => exception.type === 'permit' && !present(exception.provision)
    && NARROWING.every((key) => !present(exception[key])))
  const type = custodians.length > 0 && bare ? 'permit' : 'deny'
  const recipients = uniqueRecipients(actors)
  const roles = [...new Set(actors.flatMap((actor) => (actor.role.coding ?? []).map((coding) => coding.code ?? '?')))]
  return {
    provision: { type, ...(base.period ? { period: base.period } : {}), actor: recipients, provision: exceptions },
    changes: [
      `provision: base ${base.type ?? 'untyped'} rule -> base ${type} to ${recipients.length} recipient(s) with ${exceptions.length} exception(s)`
        + (Object.keys(narrowing).length ? `, ${Object.keys(narrowing).join(', ')} moved to the exceptions` : ''),
      ...(roles.some((code) => code !== RECIPIENT_ROLE.code) ? [`actor role ${roles.join(', ')} -> ${RECIPIENT_ROLE.code}`] : []),
      ...(custodians.length ? [`custodian (${CUSTODIAN_ROLE.code}) named in the exception`] : []),
    ],
  }
}

function isPrivacyConsent(consent: Consent): boolean {
  return (consent.scope?.coding ?? []).some((coding) => coding.code === PRIVACY_SCOPE.code && (coding.system ?? PRIVACY_SCOPE.system) === PRIVACY_SCOPE.system)
}

function kindOf(consent: Consent, kinds: readonly ConsentKind[]): ConsentKind | undefined {
  const marks = codings(consent)
  return kinds.find(({ category }) => marks.some((coding) => coding.system === category.system && coding.code === category.code))
}

function sourceOf(consent: Consent, share: boolean, kind: ConsentKind | undefined): Attachment {
  const firstCategory = consent.category?.[0]
  const title = kind?.sourceTitle ?? (share ? SHL_CONSENT_CATEGORY.display : undefined)
    ?? firstCategory?.text ?? firstCategory?.coding?.find((coding) => coding.display)?.display ?? 'Consent'
  const document = kind?.document
  const signed = document && (consent.identifier ?? []).some((identifier) => identifier.system !== undefined && document.identifierSystems.includes(identifier.system))
  return { ...(signed ? { contentType: document.contentType } : {}), title, ...(consent.dateTime ? { creation: consent.dateTime } : {}) }
}

/**
 * The PCF form of a stored patient-privacy Consent that decides every request as it did. Id, identifiers, status,
 * extensions, dates and categories stay; a share's earlier marker moves to the Proxy Smart category; organization,
 * source and policy.uri are filled in only where missing, and policyRule gives way to policy.uri.
 */
export function mapToPcf(consent: Consent, settings: PcfMapperSettings): PcfMapping {
  if (!isPrivacyConsent(consent)) return { kind: 'ignored', reason: 'not a patient-privacy Consent, so outside the PCF profile' }
  if (!consent.provision) return { kind: 'ignored', reason: 'no provision: a statement that grants no one access' }
  const changes: string[] = []
  const next: Consent = { ...consent }
  try {
    if (!isPcfProvision(consent.provision)) {
      const rewritten = pcfProvision(consent.provision)
      next.provision = rewritten.provision
      changes.push(...rewritten.changes)
    }
  } catch (error) {
    if (error instanceof Unsupported) return { kind: 'unsupported', reason: error.message }
    throw error
  }
  const legacyShare = codings(consent).some(isLegacyShareCoding)
  const share = legacyShare || isShareConsent(consent)
  const kind = kindOf(consent, settings.kinds)
  if (legacyShare) {
    next.category = recodeShareCategory(consent.category ?? [])
    changes.push(`category: share marker recoded to ${SHL_CONSENT_CATEGORY.system}`)
  }
  if (!present(consent.organization)) {
    next.organization = [settings.organization]
    changes.push(`organization: added ${settings.organization.display ?? settings.organization.reference ?? 'the deployment'}`)
  }
  if (!consent.sourceAttachment && !consent.sourceReference) {
    next.sourceAttachment = sourceOf(consent, share, kind)
    changes.push(`sourceAttachment: added "${next.sourceAttachment.title}"`)
  }
  if (!present(consent.policy)) {
    const uri = kind?.policyUri ?? (share ? settings.sharePolicyUri : settings.privacyPolicyUri)
    next.policy = [{ uri }]
    changes.push(`policy: added ${uri}`)
  }
  if (consent.policyRule) {
    delete next.policyRule
    changes.push('policyRule: removed, policy.uri states the policy')
  }
  return changes.length ? { kind: 'rewrite', consent: next, changes } : { kind: 'current' }
}

export type ConsentValidator = (consent: Consent) => Promise<string[]>

export async function validateMappedConsent(consent: Consent): Promise<string[]> {
  const validate = isShareConsent(consent) ? validateMaxHealthShareConsent : validateMaxHealthConsent
  return (await validate(consent)).errors
}

function rulesOf(rule: ConsentProvision | undefined): ConsentProvision[] {
  return rule ? [rule, ...(rule.provision ?? []).flatMap(rulesOf)] : []
}

function requesterOf(actor: ConsentProvisionActor): Partial<ConsentRequest> {
  const identifier = actor.reference.identifier?.value
  if (identifier) return { clientId: identifier }
  const [type, id] = (actor.reference.reference ?? '').split('/').slice(-2)
  if (!type || !id) return {}
  return {
    ...(type === 'Organization' ? { organizations: new Set([id]) } : {}),
    ...(CLIENT_TYPES.has(type) ? { clientId: id } : { fhirUser: `${type}/${id}` }),
  }
}

/** Every request the Consent can tell apart: its actors and a stranger, its classes and another type, before, inside and after its periods. */
function requestsTold(consent: Consent, serverUrl: string): { request: ConsentRequest; now: number }[] {
  const rules = rulesOf(consent.provision)
  const requesters = [STRANGER, ...rules.flatMap((rule) => (rule.actor ?? []).map(requesterOf))]
  const types = [null, UNNAMED_TYPE, ...new Set(rules.flatMap((rule) => (rule.class ?? []).flatMap((coding) => coding.code ?? [])))]
  const instants = [Date.now(), ...rules.flatMap((rule) => {
    const span = rule.period ? periodSpan(rule.period) : null
    return span ? [span.start - 1, span.start, span.end, span.end + 1].filter(Number.isFinite) : []
  })]
  return requesters.flatMap((requester) => types.flatMap((resourceType) => OPERATIONS.flatMap((operation) => instants.map((now) => ({
    now,
    request: { clientId: 'migration-check', fhirUser: null, practitioner: null, organizations: new Set<string>(), resourceType, operation, serverUrl, ...requester },
  })))))
}

export interface DecisionDrift {
  request: ConsentRequest
  now: number
  was: ConsentRuling | null
  is: ConsentRuling | null
}

/** The first request the mapped Consent would decide differently from the stored one, if any. */
export function decisionDrift(before: Consent, after: Consent, serverUrl: string): DecisionDrift | null {
  for (const { request, now } of requestsTold(before, serverUrl)) {
    const was = consentRuling(before, request, now)
    const is = consentRuling(after, request, now)
    if (was !== is) return { request, now, was, is }
  }
  return null
}

function describeDrift({ request, now, was, is }: DecisionDrift): string {
  const who = request.fhirUser ?? request.clientId
  return `would decide ${is ?? 'nothing'} instead of ${was ?? 'nothing'} for ${who} ${request.operation} ${request.resourceType ?? 'any type'} at ${new Date(now).toISOString()}`
}

export type MappingOutcome = 'current' | 'rewrite' | 'refused' | 'unsupported' | 'ignored'

export interface ConsentMapping {
  reference: string
  outcome: MappingOutcome
  changes: string[]
  problems: string[]
  mapped?: Consent
}

/** What mapping one stored Consent would do; a mapping that decides any request differently or fails the profile is refused. */
export async function planPcfMapping(
  consent: FhirConsent,
  settings: PcfMapperSettings,
  validate: ConsentValidator = validateMappedConsent,
  serverUrl = 'https://fhir.invalid/fhir',
): Promise<ConsentMapping> {
  const reference = `Consent/${consent.id ?? '(no id)'}`
  if (!isR4Consent(consent)) return { reference, outcome: 'unsupported', changes: [], problems: ['not an R4 Consent'] }
  const mapping = mapToPcf(consent, settings)
  if (mapping.kind === 'current') return { reference, outcome: 'current', changes: [], problems: [] }
  if (mapping.kind !== 'rewrite') return { reference, outcome: mapping.kind, changes: [], problems: [mapping.reason] }
  const drift = decisionDrift(consent, mapping.consent, serverUrl)
  const problems = drift ? [describeDrift(drift)] : await validate(mapping.consent)
  return problems.length
    ? { reference, outcome: 'refused', changes: mapping.changes, problems }
    : { reference, outcome: 'rewrite', changes: mapping.changes, problems: [], mapped: mapping.consent }
}
