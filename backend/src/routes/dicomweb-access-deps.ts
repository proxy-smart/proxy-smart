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
import { createFhirTarget, imagingStudyLookups, type FhirTarget } from '../lib/fhir-request-pipeline'
import type { DicomAccessDeps } from '../lib/dicomweb-access'
import { askAdmissionService, uploadedStudyUids, type UploadAdmissionDeps } from '../lib/dicom-upload-admission'
import { measureStudyStorage } from '../lib/dicom-storage'
import { linkedIdentityFor } from '../lib/authorship-identity'
import { upstreamFetch } from '../lib/upstream-fetch'

/** The FHIR server whose ImagingStudies govern DICOMweb access. */
async function defaultTarget(): Promise<FhirTarget | null> {
  const server = await getDefaultFhirServer()
  return server && createFhirTarget(server, server.identifier, server.metadata.fhirVersion)
}

async function recordRefusesNewData(patientId: string, authHeader: string): Promise<boolean | null> {
  const target = await defaultTarget()
  if (!target) return null
  const server = target.serverInfo
  return refusesNewData({
    serverUrl: server.url, serverId: server.identifier, serverName: server.identifier, authHeader, upstreamFetch: target.upstreamFetch,
  }, patientId)
}

async function studiesUploadedBy(actor: string, caller: Record<string, unknown>, authHeader: string): Promise<string[]> {
  const target = await defaultTarget()
  if (!target) throw new Error('No FHIR server is configured to hold ImagingStudies')
  const server = target.serverInfo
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
  searchImagingStudies: async (caller, query) => {
    const target = await defaultTarget()
    return target ? imagingStudyLookups(target).searchImagingStudies(caller, query) : { status: 503, studyUids: [] }
  },
  callerIdentity: (caller, authHeader) => resolveCallerIdentity(caller, authHeader),
  refusesNewData: recordRefusesNewData,
  studyFiled: async (studyUid) => {
    const target = await defaultTarget()
    return target ? imagingStudyLookups(target).studyFiled(studyUid) : null
  },
}
