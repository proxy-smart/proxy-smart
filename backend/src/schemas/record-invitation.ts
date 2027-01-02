// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { t, type Static } from 'elysia'

const InvitationStatus = t.Union([t.Literal('invited'), t.Literal('accepted')], {
  description: 'Whether an account already acts as this RelatedPerson',
})

export const ReceivedInvitation = t.Object({
  relatedPersonId: t.String({ description: 'The RelatedPerson the patient named' }),
  patientName: t.Optional(t.String({ description: 'Whose record it is' })),
  status: InvitationStatus,
}, { title: 'ReceivedInvitation' })
export type ReceivedInvitationType = Static<typeof ReceivedInvitation>

export const SentInvitation = t.Object({
  relatedPersonId: t.String({ description: 'The RelatedPerson the patient named' }),
  email: t.String({ description: 'The address the patient invited' }),
  status: InvitationStatus,
}, { title: 'SentInvitation' })
export type SentInvitationType = Static<typeof SentInvitation>

export const ReceivedInvitationsResponse = t.Object({
  invitations: t.Array(ReceivedInvitation),
}, { title: 'ReceivedInvitationsResponse' })

export const SentInvitationsResponse = t.Object({
  invitations: t.Array(SentInvitation),
}, { title: 'SentInvitationsResponse' })

export const InvitationParams = t.Object({
  relatedPersonId: t.String({ pattern: '^[A-Za-z0-9\\-.]{1,64}$', description: 'Id of the RelatedPerson' }),
})

export const InvitationNotice = t.Object({
  sent: t.Boolean({ description: 'Whether the email was sent; false when the deployment has no email service' }),
  link: t.Union([t.String(), t.Null()], { description: 'Where the invited person signs in to answer, to pass on by hand' }),
}, { title: 'InvitationNotice' })
export type InvitationNoticeType = Static<typeof InvitationNotice>
