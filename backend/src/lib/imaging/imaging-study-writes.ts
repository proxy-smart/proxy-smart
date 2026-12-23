// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// DICOMweb access follows the ImagingStudies that name a study, so an ImagingStudy written through
// the FHIR proxy names only studies its writer could file imaging into.

import { refusal, upstreamUnverifiable, type Refusal } from '../access-decision'
import { claimedStudyUids } from '../dicom-uid'
import { findStudy, type DicomAccessDeps, type DicomAccessMode } from '../dicomweb-access'
import { parseFhirPath } from '../fhir-capabilities'
import type { FhirCaller, FhirRequestInput } from '../fhir-request-pipeline'
import { logger } from '../logger'
import { patchRefusal } from '../patient-compartment/patch-guard'
import { resolveScopeOperation } from '../smart-scope-grants'
import { isRecord, parseJson } from '../type-guards'
import { studyFiling } from './study-filing'

export type ImagingStudyWriteDeps = Pick<DicomAccessDeps, 'mode' | 'searchImagingStudies' | 'studyFiled'>

const IMAGING_STUDY = 'ImagingStudy'
const STUDY_ELEMENTS: ReadonlySet<string> = new Set(['identifier'])
const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH'])

/** The studies a create, update or patch would have an ImagingStudy name, or why they cannot be known; null when it writes none. */
export function writtenStudyUids(req: Pick<FhirRequestInput, 'method' | 'resourcePath' | 'body'>): string[] | Refusal | null {
  if (!WRITE_METHODS.has(req.method)) return null
  const path = parseFhirPath(req.resourcePath, req.method)
  if (path.isOperation || path.isHistory || resolveScopeOperation(req.method, req.resourcePath).isSearch) return null
  const addressed = path.resourceType === IMAGING_STUDY
  if (req.method === 'PATCH') {
    const reason = addressed ? patchRefusal(parseJson(req.body), IMAGING_STUDY, STUDY_ELEMENTS, 'the studies an ImagingStudy names') : null
    return reason ? refusal(reason) : null
  }
  const resource = parseJson(req.body)
  if (isRecord(resource) && resource.resourceType === IMAGING_STUDY) return [...new Set(claimedStudyUids(resource))]
  return addressed ? refusal('An ImagingStudy is written as a JSON resource, so the studies it names can be checked.') : null
}

function held(mode: DicomAccessMode, decision: Refusal, detail: Record<string, unknown>): Refusal | null {
  logger.fhir.warn('ImagingStudy write refused by the study filing rule', { ...detail, reason: decision.message, wouldDeny: mode !== 'enforce' })
  return mode === 'enforce' ? decision : null
}

/** Every study a written ImagingStudy names is one the caller can already find, or one no ImagingStudy names yet. */
export async function imagingStudyWriteRefusal(
  caller: FhirCaller,
  req: Pick<FhirRequestInput, 'method' | 'resourcePath' | 'body'>,
  deps: ImagingStudyWriteDeps,
): Promise<Refusal | null> {
  const mode = deps.mode()
  if (mode === 'disabled') return null
  const written = writtenStudyUids(req)
  if (written === null) return null
  const detail = { method: req.method, resourcePath: req.resourcePath }
  if (!Array.isArray(written)) return held(mode, written, detail)
  for (const studyUid of written) {
    const filing = await studyFiling(await findStudy(caller, studyUid, deps.searchImagingStudies), () => deps.studyFiled(studyUid))
    if (filing === 'unverifiable') {
      return held(mode, upstreamUnverifiable('Whether this ImagingStudy may name its studies could not be checked right now. Please try again.'), { ...detail, studyUid })
    }
    if (filing === 'refused') {
      return held(mode, refusal('An ImagingStudy may name only studies you can already find, or studies no ImagingStudy names yet.'), { ...detail, studyUid })
    }
  }
  return null
}
