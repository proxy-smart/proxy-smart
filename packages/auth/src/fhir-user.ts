/** Helpers for a SMART fhirUser: its type, its Patient id, and its absolute form. */

import { parseFhirReference } from '@proxy-smart/guards'

const FHIR_USER_TYPES: ReadonlySet<string> = new Set(['Patient', 'Practitioner', 'PractitionerRole', 'RelatedPerson', 'Person'])

/** The id of a fhirUser that is a Patient (`Patient/123` or an absolute URL), else null. */
export function extractPatientFromFhirUser(fhirUser: string): string | null {
  const target = parseFhirReference(fhirUser)
  return target?.type === 'Patient' ? target.id : null
}

/** The resource type of a fhirUser, when it is one SMART allows a user to be. */
export function getFhirUserResourceType(fhirUser: string): string | null {
  const type = parseFhirReference(fhirUser)?.type
  return type !== undefined && FHIR_USER_TYPES.has(type) ? type : null
}

/** Check if a fhirUser reference is already an absolute URL */
export function isAbsoluteUrl(fhirUser: string): boolean {
  return fhirUser.startsWith('http://') || fhirUser.startsWith('https://')
}

/**
 * Convert a relative fhirUser reference to an absolute URL.
 *
 * @param fhirUser - Relative reference (e.g., "Practitioner/123")
 * @param fhirBaseUrl - FHIR server base URL (e.g., "https://proxy.example.com/proxy-smart-backend/default/R4")
 * @returns Absolute URL or the original value if already absolute
 */
export function toAbsoluteFhirUser(fhirUser: string, fhirBaseUrl: string): string {
  if (isAbsoluteUrl(fhirUser)) return fhirUser
  return `${fhirBaseUrl}/${fhirUser}`
}
