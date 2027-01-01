// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord, isStringArray } from '@proxy-smart/guards'
import { isIdentityCandidate } from '../identity-choice'
import type { LaunchSession } from '../types'

type Kind<T> = T extends string ? 'string' : T extends boolean ? 'boolean' : T extends number ? 'number' : T extends string[] ? 'strings' : 'identities'
type Rule<T> = undefined extends T ? `${Kind<NonNullable<T>>}?` : Kind<T>

const SHAPE: { [K in keyof LaunchSession]-?: Rule<LaunchSession[K]> } = {
  clientRedirectUri: 'string',
  clientState: 'string',
  clientId: 'string',
  scope: 'string',
  codeChallenge: 'string?',
  codeChallengeMethod: 'string?',
  patient: 'string?',
  encounter: 'string?',
  fhirUser: 'string?',
  intent: 'string?',
  smartStyleUrl: 'string?',
  tenant: 'string?',
  needPatientBanner: 'boolean?',
  fhirContext: 'string?',
  appContext: 'string?',
  needsPatientPicker: 'boolean?',
  needsEncounterPicker: 'boolean?',
  encounterOffered: 'strings?',
  launchSub: 'string?',
  authCodeHash: 'string?',
  ehrLaunch: 'boolean?',
  prompt: 'string?',
  needsIdentityPicker: 'boolean?',
  identityOffered: 'identities?',
  pickerAllowed: 'boolean?',
  identityUnresolved: 'boolean?',
  aud: 'string?',
  resources: 'strings?',
  userSub: 'string?',
  fhirUserSub: 'string?',
  needsConsent: 'boolean?',
  consentUserId: 'string?',
  createdAt: 'number',
}

function matches(rule: string, value: unknown): boolean {
  if (value === undefined) return rule.endsWith('?')
  switch (rule.replace(/\?$/, '')) {
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'identities': return Array.isArray(value) && value.every(isIdentityCandidate)
    default: return isStringArray(value)
  }
}

/** Whether a value read back from a shared store (JSON) is a well-formed LaunchSession. */
export function isLaunchSession(value: unknown): value is LaunchSession {
  return isRecord(value) && Object.entries(SHAPE).every(([field, rule]) => matches(rule, value[field]))
}
