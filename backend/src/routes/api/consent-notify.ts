// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Consent Notification Routes (SMART-authenticated)
 *
 * POST /api/consent/notify-access-request
 *
 * Sends an email notification to a patient when a practitioner requests
 * access to their data. Looks up the patient's email from Keycloak,
 * then sends via Resend.
 */

import { Elysia, t } from 'elysia'
import { getServiceAccountAdmin } from '@/lib/service-account-admin'
import { logger } from '@/lib/logger'
import { config } from '@/config'
import { validateToken } from '@/lib/auth'
import { issuedFhirUser, normalizeFhirUser } from '@/lib/patient-context'
import { getDefaultFhirServer } from '@/lib/fhir-server-store'
import { personsLinkedTo } from '@/lib/fhir-person-admin'
import { parseFhirReference } from '@proxy-smart/guards'
import { optionalString } from '@/lib/type-guards'
import { extractBearer } from '@maxhealth.tech/mcp-http/verify'
import { sendEmail, isEmailConfigured } from '@/lib/email'
import { actionEmailHtml } from '@/lib/action-email'
import { resolveConsentAppUrl } from '@/lib/runtime-config'
import { AccessRequestNotificationResponse } from '@/schemas/consent'
import { CommonErrorResponses, ErrorResponse } from '@/schemas/common'
import { escapeHtml } from '@maxhealth.tech/prefab'

// ── Helpers ──────────────────────────────────────────────────────────────────

/** The Persons that are this patient on the default FHIR server. */
async function personReferences(patientRef: string): Promise<string[]> {
  const target = parseFhirReference(patientRef)
  const server = await getDefaultFhirServer()
  if (target?.type !== 'Patient' || !server) return []
  return (await personsLinkedTo(server.identifier, 'Patient', target.id)).map((id) => `Person/${id}`)
}

/** The verified address of an account tied to the patient, directly or through a Person. */
async function findUserEmailByFhirPatient(patientRef: string): Promise<string | null> {
  if (!config.keycloak.isConfigured) return null

  try {
    const admin = await getServiceAccountAdmin()
    const emailOf = async (fhirUser: string) =>
      (await admin.users.find({ realm: admin.realmName, q: `fhirUser:${fhirUser}`, max: 5 })).find((user) => user.email && user.emailVerified)?.email
    const direct = await emailOf(patientRef)
    if (direct) return direct
    for (const person of await personReferences(patientRef)) {
      const email = await emailOf(person)
      if (email) return email
    }
    return null
  } catch (err) {
    logger.server.error('Failed to look up patient email', { err, patientRef })
    return null
  }
}

function buildAccessRequestEmailHtml(params: {
  patientName: string
  practitionerName: string
  reason?: string
  resourceTypes: string[]
  consentAppUrl: string
}): string {
  const { patientName, practitionerName, reason, resourceTypes, consentAppUrl } = params
  const typesList = resourceTypes.length > 0
    ? resourceTypes.map(t => `<li>${escapeHtml(t)}</li>`).join('')
    : '<li>All available records</li>'

  return actionEmailHtml({
    heading: 'New Access Request',
    body: `
  <p>Hi ${escapeHtml(patientName)},</p>
  <p><strong>${escapeHtml(practitionerName)}</strong> has requested access to your medical records.</p>
  ${reason ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ''}
  <p><strong>Requested records:</strong></p>
  <ul>${typesList}</ul>
  <p>You can review and approve or deny this request in your consent portal:</p>`,
    action: { label: 'Review Request', url: consentAppUrl },
    ifUnexpected: 'If you did not expect this request, you can safely ignore this email or deny the request.',
  })
}

// ── Route ────────────────────────────────────────────────────────────────────

export const consentNotifyRoutes = new Elysia({ prefix: '/consent', tags: ['consent'] })
  .post(
    '/notify-access-request',
    async ({ body, set, headers }) => {
      // Validate SMART access token (practitioner must be authenticated)
      const token = extractBearer(headers.authorization)
      if (!token) {
        set.status = 401
        return { error: 'Unauthorized', details: 'Bearer token required' }
      }

      let caller: Awaited<ReturnType<typeof validateToken>>
      try {
        caller = await validateToken(token)
      } catch {
        set.status = 401
        return { error: 'Unauthorized', details: 'Invalid or expired token' }
      }

      // Only a practitioner asks a patient for access; any other caller could use this to email any patient.
      const fhirUser = normalizeFhirUser(await issuedFhirUser(caller) ?? optionalString(caller.fhirUser) ?? '')
      if (!/^(Practitioner|PractitionerRole)\//.test(fhirUser)) {
        set.status = 403
        return { error: 'Forbidden', details: 'Only a practitioner can request access to a patient record' }
      }

      if (!isEmailConfigured()) {
        set.status = 503
        return { error: 'Email not configured', details: 'Set RESEND_API_KEY or SMTP_HOST' }
      }

      const { patientReference, patientName, practitionerName, reason, resourceTypes } = body

      // Look up patient's email from Keycloak
      const patientEmail = await findUserEmailByFhirPatient(patientReference)
      if (!patientEmail) {
        logger.server.info('No email found for patient — skipping notification', { patientReference })
        return { sent: false, reason: 'Patient email not found or not verified' }
      }

      // Build the consent app URL
      const consentAppUrl = await resolveConsentAppUrl() || `${config.baseUrl}/consent-app/`

      const sent = await sendEmail({
        to: patientEmail,
        subject: `${practitionerName} requested access to your medical records`,
        html: buildAccessRequestEmailHtml({
          patientName: patientName || 'there',
          practitionerName,
          reason,
          resourceTypes: resourceTypes || [],
          consentAppUrl,
        }),
        text: `${practitionerName} has requested access to your medical records. Visit ${consentAppUrl} to review and approve or deny this request.`,
      })

      return { sent }
    },
    {
      body: t.Object({
        patientReference: t.String({ description: 'FHIR Patient reference (e.g. Patient/123)' }),
        patientName: t.Optional(t.String({ description: 'Patient display name' })),
        practitionerName: t.String({ description: 'Practitioner display name' }),
        reason: t.Optional(t.String({ description: 'Reason for access request' })),
        resourceTypes: t.Optional(t.Array(t.String(), { description: 'Requested FHIR resource types' })),
      }),
      response: { 200: AccessRequestNotificationResponse, ...CommonErrorResponses, 503: ErrorResponse },
      detail: {
        summary: 'Notify patient of access request',
        description: 'Sends an email to the patient when a practitioner requests access to their data.',
      },
    },
  )
