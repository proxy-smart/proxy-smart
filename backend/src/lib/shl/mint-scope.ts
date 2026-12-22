// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { parseTokenScopes } from '@proxy-smart/auth'
import { tokenClientId } from '../jwt-claims'
import { logger } from '../logger'
import { getRuntimeAccessControlConfig } from '../runtime-config'
import { resolveScopeGrant } from '../smart-scope-grants'
import type { ShlWriteScope } from './session'

const IMAGING_STUDY = 'ImagingStudy'
const PATIENT = 'Patient'

export interface ShareReach {
  studyInstanceUID?: string
  writeScope?: ShlWriteScope
}

type Access = readonly [resourceType: string, method: string, resourcePath: string]

const readAndSearch = (type: string): Access[] => [[type, 'GET', `${type}/id`], [type, 'GET', `${type}?_id=id`]]

/** What a share lets its holder do: one study and its patient, or the whole record of every type, plus filing imaging when it takes uploads. */
function sharedAccess(share: ShareReach): Access[] {
  const reads = share.studyInstanceUID ? [...readAndSearch(IMAGING_STUDY), ...readAndSearch(PATIENT)] : readAndSearch('*')
  const writes: Access[] = share.writeScope?.dicom
    ? [[IMAGING_STUDY, 'POST', IMAGING_STUDY], [IMAGING_STUDY, 'PUT', `${IMAGING_STUDY}?identifier=id`]]
    : []
  return [...reads, ...writes]
}

/** Why these scopes cannot make this share, or null: each access the share hands on needs an unconstrained grant. */
export function shareScopeRefusal(tokenScopes: readonly string[], share: ShareReach): string | null {
  const missing = sharedAccess(share).filter(([type, method, path]) => resolveScopeGrant(tokenScopes, type, method, path).kind !== 'full')
  if (missing.length === 0) return null
  const what = share.studyInstanceUID ? 'one imaging study needs patient/ImagingStudy.rs and patient/Patient.rs' : 'the whole record needs patient/*.rs'
  const upload = share.writeScope?.dicom ? ', and taking uploads patient/ImagingStudy.cu' : ''
  return `The token does not grant everything this link would hand on: sharing ${what}${upload}, unconstrained.`
}

/** The refusal under the deployment's scope enforcement: refused in enforce, logged in audit-only, unchecked when disabled. */
export function mintScopeRefusal(tokenPayload: Record<string, unknown>, share: ShareReach): string | null {
  const mode = getRuntimeAccessControlConfig().scopeEnforcement
  if (mode === 'disabled') return null
  const refusal = shareScopeRefusal([...parseTokenScopes(tokenPayload)], share)
  if (refusal) logger.auth.warn('SHL mint asks for more than the token grants', { mode, clientId: tokenClientId(tokenPayload) })
  return mode === 'enforce' ? refusal : null
}
