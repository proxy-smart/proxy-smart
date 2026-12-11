// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export { isRecord, requireRecord, stringEntries, parseJson, parseJsonRecord } from './record'
export { optionalString, optionalNumber, isStringArray, stringArray, stringList, isOneOf } from './values'
export { hostMatchesDomain, isHttpUrl, sameOrigin, trimTrailingSlashes } from './url'
export {
  fetchSmartConfiguration,
  parseSmartConfiguration,
  smartConfigurationUrl,
  type FetchSmartConfigurationOptions,
  type SmartConfiguration,
  type SmartConfigurationFetch,
} from './smart-configuration'
export {
  ENFORCEMENT_MODES,
  ACCESS_POSTURE_SETTINGS,
  isEnforcementMode,
  requireEnforcementMode,
  accessPostureMode,
  parseAccessPosture,
  type EnforcementMode,
  type AccessPostureKey,
  type AccessPosture,
} from './posture'
