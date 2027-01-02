// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// A patient invites someone by naming a RelatedPerson and its email address in their own Consent. Whoever proves that
// address may accept, which links the RelatedPerson to their account; the Consent alone decides what it opens.

import { literalReferenceTarget, trimTrailingSlashes } from '@proxy-smart/guards'
import type { ReceivedInvitationType, SentInvitationType } from '@/schemas/record-invitation'
import { setUserAttribute } from './admin-utils'
import { isFhirConsent } from './consent/types'
import { isR4Consent, periodSpan } from './consent/provision-rules'
import { parseFhirPersons } from './fhir-person-associations'
import { addPersonLink, createPerson, personsLinkedTo } from './fhir-person-admin'
import { UPSTREAM_PAGE_SIZE, bundleResources } from './fhir-bundle'
import { getDefaultFhirServer, type FHIRServerInfo } from './fhir-server-store'
import { upstreamFhirQuery } from './fhir-upstream-query'
import { getAttr } from './keycloak-component-config'
import { lookupStored, type StoredLookupContext } from './patient-compartment/stored-resource'
import { normalizeFhirUser } from './patient-context'
import { getRuntimeIalConfig } from './runtime-config'
import { clearRelations, patientName, relationOf } from './related-person'
import { SHL_WRITE_SCOPE, getServiceAccountToken, serviceAccountFhirHeaders } from './service-account'
import { getServiceAccountAdmin } from './service-account-admin'
import { isRecord, optionalString } from './type-guards'
import { upstreamFetch } from './upstream-fetch'

const EMAIL_URI_SYSTEM = 'urn:ietf:rfc:3986'
const EMAIL_URI_SCHEME = 'mailto:'

export class InvitationError extends Error {
  constructor(readonly status: 403 | 404 | 409 | 502 | 503, message: string) {
    super(message)
    this.name = 'InvitationError'
  }
}

type Resource = Record<string, unknown> & { id: string }

interface Records extends StoredLookupContext {
  server: FHIRServerInfo
}

interface Account {
  userId: string
  /** Only when the identity provider verified it. */
  email: string | null
  fhirUser: string | null
  names: { firstName: string; lastName: string }
}

interface Invitation {
  relative: Resource
  patientId: string
  email: string
  /** The Persons that already link to it. */
  holders: string[]
}

const NOT_FOUND = 'This invitation does not exist or has ended'

async function records(): Promise<Records> {
  const server = await getDefaultFhirServer()
  if (!server) throw new InvitationError(503, 'No FHIR server is configured')
  const token = await getServiceAccountToken(SHL_WRITE_SCOPE)
  return { server, serverUrl: trimTrailingSlashes(server.url), serverName: server.identifier, authHeader: `Bearer ${token}`, upstreamFetch }
}

async function accountOf(userId: string): Promise<Account> {
  const user = await (await getServiceAccountAdmin()).users.findOne({ id: userId })
  if (!user) throw new InvitationError(403, 'The token names no account')
  return {
    userId,
    email: user.emailVerified && user.email ? user.email.toLowerCase() : null,
    fhirUser: normalizeFhirUser(getAttr(user.attributes, 'fhirUser') ?? '') || null,
    names: { firstName: user.firstName || user.username || '', lastName: user.lastName || user.username || '' },
  }
}

const personOf = ({ fhirUser }: Account): string | null => (fhirUser?.startsWith('Person/') ? fhirUser.slice('Person/'.length) : null)

async function search(ctx: Records, resourceType: string, params: Record<string, string>): Promise<Resource[]> {
  const query = new URLSearchParams({ ...params, _count: String(UPSTREAM_PAGE_SIZE) })
  const bundle = await upstreamFhirQuery(ctx, `${ctx.serverUrl}/${resourceType}?${query}`, 'invitation lookup')
  if (!bundle) throw new InvitationError(502, 'The invitation could not be checked right now. Please try again.')
  return bundleResources(bundle, (value): value is Resource => isRecord(value) && value.resourceType === resourceType && typeof value.id === 'string')
}

async function stored(ctx: Records, resourceType: string, id: string): Promise<Record<string, unknown> | null> {
  const found = await lookupStored(ctx, resourceType, id, 'invitation lookup')
  if (found.status === 'unverifiable') throw new InvitationError(502, 'The invitation could not be checked right now. Please try again.')
  return found.status === 'found' ? found.resource : null
}

/** The address a patient's active Consent invites to act as `relativeId`, unless its period is over. */
export function invitedEmail(consent: unknown, relativeId: string, patientId: string, serverUrl: string, now: number = Date.now()): string | null {
  if (!isFhirConsent(consent) || !isR4Consent(consent) || consent.status !== 'active') return null
  const names = (reference: string | undefined, type: string, id: string) => {
    const target = reference ? literalReferenceTarget(reference, serverUrl) : null
    return target !== null && target.local && target.type === type && target.id === id
  }
  const { provision } = consent
  if (!names(consent.patient?.reference, 'Patient', patientId) || !provision) return null
  const span = provision.period ? periodSpan(provision.period) : undefined
  if (span === null || (span && span.end < now)) return null
  for (const { reference } of provision.actor ?? []) {
    const { system, value } = reference.identifier ?? {}
    if (names(reference.reference, 'RelatedPerson', relativeId) && system === EMAIL_URI_SYSTEM && value?.startsWith(EMAIL_URI_SCHEME)) {
      return value.slice(EMAIL_URI_SCHEME.length).toLowerCase()
    }
  }
  return null
}

async function invitationOf(ctx: Records, relative: Resource): Promise<Invitation | null> {
  const relation = relationOf(relative, ctx.serverUrl)
  if (relation.status !== 'acts-for') return null
  const { patientId } = relation
  const consents = await search(ctx, 'Consent', { patient: `Patient/${patientId}`, status: 'active' })
  const email = consents.map((consent) => invitedEmail(consent, relative.id, patientId, ctx.serverUrl)).find((address) => address !== null)
  if (!email) return null
  return { relative, patientId, email, holders: await personsLinkedTo(ctx.serverName, 'RelatedPerson', relative.id) }
}

async function invitationById(ctx: Records, relativeId: string): Promise<Invitation> {
  const relative = await stored(ctx, 'RelatedPerson', relativeId)
  const invitation = relative && await invitationOf(ctx, { ...relative, id: relativeId })
  if (!invitation) throw new InvitationError(404, NOT_FOUND)
  return invitation
}

const heldBy = (invitation: Invitation, personId: string | null): boolean => personId !== null && invitation.holders.includes(personId)

/** Whether this account may see and answer the invitation: it holds it, or proved the invited address and nobody holds it. */
const isFor = (invitation: Invitation, account: Account): boolean =>
  heldBy(invitation, personOf(account)) || (invitation.holders.length === 0 && invitation.email === account.email)

/** The invitations this account received, answered or not. */
export async function receivedInvitations(userId: string): Promise<ReceivedInvitationType[]> {
  const account = await accountOf(userId)
  if (!account.email) return []
  const ctx = await records()
  const named = await search(ctx, 'RelatedPerson', { email: account.email })
  const invitations = await Promise.all(named.map((relative) => invitationOf(ctx, relative)))
  return Promise.all(invitations.flatMap((invitation) => (invitation && isFor(invitation, account) ? [invitation] : [])).map(async (invitation) => {
    const patient = await stored(ctx, 'Patient', invitation.patientId)
    const name = patient ? patientName(patient) : undefined
    return {
      relatedPersonId: invitation.relative.id,
      ...(name && { patientName: name }),
      status: invitation.holders.length > 0 ? 'accepted' as const : 'invited' as const,
    }
  }))
}

/** Whom the patient invited, and who accepted. */
export async function sentInvitations(patientId: string): Promise<SentInvitationType[]> {
  const ctx = await records()
  const relatives = await search(ctx, 'RelatedPerson', { patient: `Patient/${patientId}` })
  const invitations = await Promise.all(relatives.map((relative) => invitationOf(ctx, relative)))
  return invitations.flatMap((invitation) => (invitation
    ? [{ relatedPersonId: invitation.relative.id, email: invitation.email, status: invitation.holders.length > 0 ? 'accepted' as const : 'invited' as const }]
    : []))
}

/** With assurance checks on, a patient's account needs the level an administrator verified, so it is not converted. */
async function ensurePerson(ctx: Records, account: Account): Promise<string> {
  const existing = personOf(account)
  if (existing) return existing
  if (account.fhirUser && !(account.fhirUser.startsWith('Patient/') && !getRuntimeIalConfig().enabled)) {
    throw new InvitationError(409, 'This account is tied to a single record. An administrator has to connect it to a Person before it can act for someone else.')
  }
  const { id } = await createPerson(ctx.serverName, { ...account.names, ...(account.email && { email: account.email }) })
  if (account.fhirUser) await addPersonLink(ctx.serverName, id, { reference: account.fhirUser, assurance: 'level1' })
  const admin = await getServiceAccountAdmin()
  const user = await admin.users.findOne({ id: account.userId })
  const persons = parseFhirPersons(getAttr(user?.attributes, 'fhir_persons'))
  await setUserAttribute(admin, account.userId, 'fhir_persons', JSON.stringify([...persons, { serverId: ctx.server.identifier, personId: id, created: new Date().toISOString() }]))
  await setUserAttribute(admin, account.userId, 'fhirUser', `Person/${id}`)
  return id
}

async function ownsRecord(ctx: Records, account: Account, patient: string): Promise<boolean> {
  if (account.fhirUser === patient) return true
  const personId = personOf(account)
  const link = personId === null ? undefined : (await stored(ctx, 'Person', personId))?.link
  return Array.isArray(link) && link.some((entry: unknown) =>
    isRecord(entry) && isRecord(entry.target) && normalizeFhirUser(optionalString(entry.target.reference) ?? '') === patient)
}

/** Links the invited RelatedPerson to the account; accepting twice changes nothing. */
export async function acceptInvitation(userId: string, relativeId: string): Promise<void> {
  const [ctx, account] = await Promise.all([records(), accountOf(userId)])
  const invitation = await invitationById(ctx, relativeId)
  if (!isFor(invitation, account)) throw new InvitationError(404, NOT_FOUND)
  if (heldBy(invitation, personOf(account))) return
  if (await ownsRecord(ctx, account, `Patient/${invitation.patientId}`)) throw new InvitationError(409, 'This is your own record')
  const personId = await ensurePerson(ctx, account)
  await addPersonLink(ctx.serverName, personId, { reference: `RelatedPerson/${relativeId}`, assurance: 'level1' })
  clearRelations()
}

/** Turns an invitation down, or stops acting for the patient: the relation ends, whoever the Consent still names. */
export async function endInvitation(userId: string, relativeId: string): Promise<void> {
  const [ctx, account] = await Promise.all([records(), accountOf(userId)])
  const invitation = await invitationById(ctx, relativeId)
  if (!isFor(invitation, account)) throw new InvitationError(404, NOT_FOUND)
  const { meta } = invitation.relative
  const version = isRecord(meta) ? optionalString(meta.versionId) : undefined
  const res = await upstreamFetch(`${ctx.serverUrl}/RelatedPerson/${relativeId}`, {
    method: 'PUT',
    headers: { ...(await serviceAccountFhirHeaders(SHL_WRITE_SCOPE)), ...(version && { 'If-Match': `W/"${version}"` }) },
    body: JSON.stringify({ ...invitation.relative, active: false }),
  })
  if (res.status === 412) throw new InvitationError(409, 'The invitation changed in the meantime. Please try again.')
  if (!res.ok) throw new InvitationError(502, `Ending the invitation failed upstream (HTTP ${res.status})`)
  clearRelations()
}

/** The address, server and patient name of an invitation this patient sent and nobody accepted yet. */
export async function openInvitation(patientId: string, relativeId: string): Promise<{ email: string; serverId: string; patientName?: string }> {
  const ctx = await records()
  const invitation = await invitationById(ctx, relativeId)
  if (invitation.patientId !== patientId || invitation.holders.length > 0) throw new InvitationError(404, NOT_FOUND)
  const patient = await stored(ctx, 'Patient', patientId)
  const name = patient ? patientName(patient) : undefined
  return { email: invitation.email, serverId: ctx.server.identifier, ...(name && { patientName: name }) }
}
