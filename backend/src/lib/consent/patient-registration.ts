// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { parseFhirPath } from '../fhir-capabilities'
import { getSmartClientConfig } from '../smart-client-config-cache'
import { isOwnServiceAccount } from './organization-membership'
import { storedConsents, type ConsentLookupContext } from './record-custody'

/** `enable`: only the app's registersPatients setting is missing. */
export type RegistrationOutcome = 'allowed' | 'refused' | 'enable' | 'unverifiable'

/** Linking a patient to their Person, or recording a Consent: what a sign-up writes before the patient's first consent stands. */
function completesRegistration(resourcePath: string, method: string): boolean {
  const { resourceType, resourceId, isOperation, compartmentType } = parseFhirPath(resourcePath, method)
  if (isOperation || compartmentType) return false
  if (resourceType === 'Consent') return method === 'POST' && !resourceId
  return resourceType === 'Person' && (method === 'PUT' ? !!resourceId : method === 'POST' && !resourceId)
}

/**
 * Whether a backend service may finish registering these patients: an admin allowed the app to,
 * it acts as itself, and none of them has a Consent in any status, a withdrawn one included.
 */
export async function patientRegistration(
  ctx: ConsentLookupContext & { resourcePath: string; method: string },
  { clientId, userId }: { clientId: string; userId: string | null },
  patientIds: readonly string[],
): Promise<RegistrationOutcome> {
  if (!completesRegistration(ctx.resourcePath, ctx.method)) return 'refused'
  if (!userId || !await isOwnServiceAccount(clientId, userId)) return 'refused'
  const consents = await storedConsents(ctx, patientIds)
  if (!consents) return 'unverifiable'
  if (consents.length > 0) return 'refused'
  return (await getSmartClientConfig(clientId)).registersPatients ? 'allowed' : 'enable'
}
