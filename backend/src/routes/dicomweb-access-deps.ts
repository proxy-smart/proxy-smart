// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * The DICOMweb authorization's view of FHIR: ImagingStudy searches run through the FHIR request
 * pipeline as the caller, so every FHIR access decision applies unchanged.
 */

import { getDefaultFhirServer } from '../lib/fhir-server-store'
import { getRuntimeAccessControlConfig } from '../lib/runtime-config'
import { resolveCallerIdentity } from '../lib/caller-identity'
import { refusesNewData } from '../lib/consent/record-custody'
import { createFhirTarget, executeFhirRequest, type FhirCaller } from '../lib/fhir-request-pipeline'
import { studyUidsOf } from '../lib/dicom-uid'
import type { DicomAccessDeps, ImagingStudySearch } from '../lib/dicomweb-access'
import { askAdmissionService, uploadedStudyUids, type UploadAdmissionDeps } from '../lib/dicom-upload-admission'
import { measureStudyStorage } from '../lib/dicom-storage'
import { linkedIdentityFor } from '../lib/authorship-identity'
import { upstreamFetch } from '../lib/upstream-fetch'
import { studyFiled } from '../lib/shl/shared-studies'
import { getServiceAccountToken } from '../lib/service-account'

async function searchImagingStudies(caller: FhirCaller, query: string): Promise<ImagingStudySearch> {
  const server = await getDefaultFhirServer()
  if (!server) return { status: 503, studyUids: [] }
  const target = createFhirTarget(server, server.identifier, server.metadata.fhirVersion)
  const { status, body } = await executeFhirRequest(target, caller, {
    method: 'GET', resourcePath: 'ImagingStudy', queryString: `?${query}`,
    headers: new Headers({ authorization: caller.authHeader, accept: 'application/fhir+json' }),
  })
  return { status, studyUids: status === 200 ? studyUidsOf(body) : [] }
}

async function recordRefusesNewData(patientId: string, authHeader: string): Promise<boolean | null> {
  const server = await getDefaultFhirServer()
  if (!server) return null
  const target = createFhirTarget(server, server.identifier, server.metadata.fhirVersion)
  return refusesNewData({
    serverUrl: server.url, serverId: server.identifier, serverName: server.identifier, authHeader, upstreamFetch: target.upstreamFetch,
  }, patientId)
}

async function studiesUploadedBy(actor: string, caller: Record<string, unknown>, authHeader: string): Promise<string[]> {
  const server = await getDefaultFhirServer()
  if (!server) throw new Error('No FHIR server is configured to hold ImagingStudies')
  const target = createFhirTarget(server, server.identifier, server.metadata.fhirVersion)
  const ctx = { serverUrl: server.url, serverName: server.identifier, authHeader, upstreamFetch: target.upstreamFetch }
  return uploadedStudyUids(ctx, actor, linkedIdentityFor(caller, { url: server.url, identifier: server.identifier }, authHeader))
}

export const dicomUploadAdmissionDeps: UploadAdmissionDeps = {
  studiesUploadedBy,
  measureFresh: (studyUids, server) => measureStudyStorage(studyUids, server, upstreamFetch, { fresh: true }),
  ask: askAdmissionService(upstreamFetch),
}

export const dicomAccessDeps: DicomAccessDeps = {
  mode: () => getRuntimeAccessControlConfig().roleBasedFiltering,
  searchImagingStudies,
  callerIdentity: (caller, authHeader) => resolveCallerIdentity(caller, authHeader),
  refusesNewData: recordRefusesNewData,
  studyFiled: async (studyUid) => {
    const server = await getDefaultFhirServer()
    if (!server) return null
    const target = createFhirTarget(server, server.identifier, server.metadata.fhirVersion)
    return studyFiled(server.url, studyUid, { fetch: target.upstreamFetch, token: () => getServiceAccountToken() })
  },
}
