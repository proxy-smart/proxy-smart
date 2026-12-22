// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from '@proxy-smart/guards'

export const DICOM_UID_SYSTEM = 'urn:dicom:uid'

/** The DICOM Study Instance UIDs one ImagingStudy names. */
export function dicomStudyUidsOf(resource: unknown): string[] {
  const identifiers = isRecord(resource) && Array.isArray(resource.identifier) ? resource.identifier : []
  return identifiers.flatMap((identifier) =>
    isRecord(identifier) && identifier.system === DICOM_UID_SYSTEM && typeof identifier.value === 'string'
      ? [identifier.value.replace(/^urn:oid:/, '')]
      : [])
}

/** Every Study Instance UID an ImagingStudy can be found by: its DICOM UID identifiers and any `urn:oid:` identifier value. */
export function claimedStudyUids(resource: unknown): string[] {
  const identifiers = isRecord(resource) && Array.isArray(resource.identifier) ? resource.identifier : []
  return identifiers.flatMap((identifier) => {
    if (!isRecord(identifier) || typeof identifier.value !== 'string') return []
    return identifier.system === DICOM_UID_SYSTEM || identifier.value.startsWith('urn:oid:') ? [identifier.value.replace(/^urn:oid:/, '')] : []
  })
}

/** The ImagingStudy search parameter matching a study UID, with or without the `urn:oid:` prefix. */
export function dicomStudyIdentifierQuery(studyUid: string): string {
  return `identifier=${encodeURIComponent(`${DICOM_UID_SYSTEM}|urn:oid:${studyUid},${DICOM_UID_SYSTEM}|${studyUid}`)}`
}

/** The DICOM Study Instance UIDs a FHIR ImagingStudy bundle names. */
export function studyUidsOf(bundle: unknown): string[] {
  if (!isRecord(bundle) || !Array.isArray(bundle.entry)) return []
  return bundle.entry.flatMap((entry) => dicomStudyUidsOf(isRecord(entry) ? entry.resource : undefined))
}
