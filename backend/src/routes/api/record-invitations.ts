// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Inviting someone to a patient's record and answering an invitation, for the deployment's consent app.

import { Elysia, type Context } from 'elysia'
import { escapeHtml } from '@maxhealth.tech/prefab'
import { actionEmailHtml } from '@/lib/action-email'
import { isConsentApp } from '@/lib/consent/consent-app-access'
import { sendEmail } from '@/lib/email'
import { serversBoundTo } from '@/lib/fhir-audience-binding'
import { FhirPersonError } from '@/lib/fhir-person-admin'
import { getAllServers } from '@/lib/fhir-server-store'
import { tokenClientId } from '@/lib/jwt-claims'
import { rateLimit } from '@/lib/rate-limit'
import { InvitationError, acceptInvitation, endInvitation, openInvitation, receivedInvitations, sentInvitations } from '@/lib/record-invitations'
import { getRuntimeConsentConfig, resolveConsentAppUrl } from '@/lib/runtime-config'
import { CommonErrorResponses, ErrorResponse, SuccessResponse } from '@/schemas/common'
import { InvitationNotice, InvitationParams, ReceivedInvitationsResponse, SentInvitationsResponse } from '@/schemas/record-invitation'
import { authenticateCaller, authenticateSelfPatient, type TokenPayload } from './patient-caller'

type Refusal = { error: string }

const ERRORS = { ...CommonErrorResponses, 409: ErrorResponse, 502: ErrorResponse, 503: ErrorResponse }
const NOTICES_PER_HOUR = 20
/** Tells the consent app to sign the reader in without asking for a patient's record, which they may not have. */
const INVITATION_PARAM = 'invitation'
const SERVER_PARAM = 'server'

/** Accounts belong to the first server: at another one, the same id is another patient. */
async function refusal(payload: TokenPayload, set: Context['set']): Promise<Refusal | null> {
  const refuse = (error: string): Refusal => {
    set.status = 403
    return { error }
  }
  if (!isConsentApp(getRuntimeConsentConfig(), tokenClientId(payload) ?? '')) return refuse('Invitations are managed in the consent app of this deployment')
  const servers = await getAllServers()
  const signedInAt = await serversBoundTo(payload.aud, servers)
  if (signedInAt.length > 0 && !signedInAt.includes(servers[0])) return refuse('Invitations are only available for records on the first FHIR server of this deployment')
  return null
}

async function answering<T>(set: Context['set'], answer: () => Promise<T>): Promise<T | Refusal> {
  try {
    set.headers['Cache-Control'] = 'no-store'
    return await answer()
  } catch (error) {
    if (!(error instanceof InvitationError) && !(error instanceof FhirPersonError)) throw error
    set.status = error.status
    return { error: error.message }
  }
}

async function accountHolder(headers: Record<string, string | undefined>, set: Context['set']): Promise<{ userId: string } | Refusal> {
  const caller = await authenticateCaller(headers, set)
  if ('error' in caller) return caller
  const refused = await refusal(caller.payload, set)
  if (refused) return refused
  if (typeof caller.payload.sub === 'string' && caller.payload.sub) return { userId: caller.payload.sub }
  set.status = 403
  return { error: 'The token names no user' }
}

async function recordOwner(headers: Record<string, string | undefined>, set: Context['set']): Promise<{ patientId: string } | Refusal> {
  const caller = await authenticateSelfPatient(headers, set, 'Record invitations')
  return 'error' in caller ? caller : await refusal(caller.payload, set) ?? { patientId: caller.patientId }
}

async function notify(patientId: string, relatedPersonId: string) {
  const { email, serverId, patientName = 'Someone' } = await openInvitation(patientId, relatedPersonId)
  const consentApp = await resolveConsentAppUrl()
  if (!consentApp) return { sent: false, link: null }
  const invitation = new URL(consentApp)
  invitation.searchParams.set(INVITATION_PARAM, relatedPersonId)
  invitation.searchParams.set(SERVER_PARAM, serverId)
  const link = invitation.href
  const instruction = `Sign in with ${email} to accept or decline.`
  const sent = await sendEmail({
    to: email,
    subject: `${patientName} wants to share their health record with you`,
    html: actionEmailHtml({
      heading: 'Health record invitation',
      body: `<p><strong>${escapeHtml(patientName)}</strong> wants to share their health record with you.</p><p>${escapeHtml(instruction)}</p>`,
      action: { label: 'Open invitation', url: link },
      ifUnexpected: 'If you do not know this person, you can ignore this email. Nothing is shared until you accept.',
    }),
    text: `${patientName} wants to share their health record with you. ${instruction} ${link}`,
  })
  return { sent, link }
}

export const recordInvitationRoutes = new Elysia({ prefix: '/record-invitations', tags: ['consent'] })

  .get('/', async ({ headers, set }) => {
    const caller = await accountHolder(headers, set)
    return 'error' in caller ? caller : answering(set, async () => ({ invitations: await receivedInvitations(caller.userId) }))
  }, {
    response: { 200: ReceivedInvitationsResponse, ...ERRORS },
    detail: {
      summary: 'Invitations I received',
      description: 'The records other patients invited the signed-in user to, matched by the verified email address of their account.',
    },
  })

  .get('/sent', async ({ headers, set }) => {
    const caller = await recordOwner(headers, set)
    return 'error' in caller ? caller : answering(set, async () => ({ invitations: await sentInvitations(caller.patientId) }))
  }, {
    response: { 200: SentInvitationsResponse, ...ERRORS },
    detail: { summary: 'Invitations I sent', description: 'Whom the signed-in patient invited to their own record, and who accepted.' },
  })

  .post('/:relatedPersonId/accept', async ({ headers, params, set }) => {
    const caller = await accountHolder(headers, set)
    return 'error' in caller ? caller : answering(set, async () => {
      await acceptInvitation(caller.userId, params.relatedPersonId)
      return { success: true, message: 'Accepted' }
    })
  }, {
    params: InvitationParams,
    response: { 200: SuccessResponse, ...ERRORS },
    detail: { summary: 'Accept an invitation', description: 'Links the RelatedPerson to the signed-in account, which can choose that record at its next sign-in.' },
  })

  .post('/:relatedPersonId/end', async ({ headers, params, set }) => {
    const caller = await accountHolder(headers, set)
    return 'error' in caller ? caller : answering(set, async () => {
      await endInvitation(caller.userId, params.relatedPersonId)
      return { success: true, message: 'Ended' }
    })
  }, {
    params: InvitationParams,
    response: { 200: SuccessResponse, ...ERRORS },
    detail: { summary: 'Decline or leave', description: 'Declines an invitation, or stops acting for the patient after accepting it, by ending the RelatedPerson.' },
  })

  .post('/:relatedPersonId/notify', async ({ headers, params, set }) => {
    const caller = await recordOwner(headers, set)
    return 'error' in caller ? caller : answering(set, () => notify(caller.patientId, params.relatedPersonId))
  }, {
    params: InvitationParams,
    transform: rateLimit({ windowMs: 60 * 60_000, max: () => NOTICES_PER_HOUR }),
    response: { 200: InvitationNotice, ...ERRORS },
    detail: { summary: 'Email an invitation', description: 'Tells the address named in the patient\'s Consent about an invitation nobody accepted yet.' },
  })
