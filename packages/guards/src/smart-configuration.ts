// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from './record'
import { optionalString, stringArray } from './values'
import { trimTrailingSlashes } from './url'

/** A `.well-known/smart-configuration` document: the fields readers rely on typed, every other field kept as published. */
export interface SmartConfiguration {
  readonly [field: string]: unknown
  issuer?: string
  jwks_uri?: string
  authorization_endpoint?: string
  token_endpoint?: string
  capabilities?: string[]
  code_challenge_methods_supported?: string[]
}

export type SmartConfigurationFetch = (url: string, init: RequestInit) => Promise<Response>

export interface FetchSmartConfigurationOptions {
  fetchFn?: SmartConfigurationFetch
  /** Default 5 seconds. */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 5000

export function smartConfigurationUrl(fhirBaseUrl: string): string {
  return `${trimTrailingSlashes(fhirBaseUrl)}/.well-known/smart-configuration`
}

export function parseSmartConfiguration(value: unknown): SmartConfiguration | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...value,
    issuer: optionalString(value.issuer),
    jwks_uri: optionalString(value.jwks_uri),
    authorization_endpoint: optionalString(value.authorization_endpoint),
    token_endpoint: optionalString(value.token_endpoint),
    capabilities: stringArray(value.capabilities),
    code_challenge_methods_supported: stringArray(value.code_challenge_methods_supported),
  }
}

/**
 * The server's SMART configuration, or undefined when it serves none (a 4xx, or a body that is not a JSON object).
 * A 5xx, a network failure or the timeout throws, so a caller can tell an outage from an absent document.
 */
export async function fetchSmartConfiguration(
  fhirBaseUrl: string,
  options: FetchSmartConfigurationOptions = {},
): Promise<SmartConfiguration | undefined> {
  const url = smartConfigurationUrl(fhirBaseUrl)
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis)
  const response = await fetchFn(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  })
  if (response.status >= 500) throw new Error(`${url} returned HTTP ${response.status}`)
  if (!response.ok) return undefined
  const body: unknown = await response.json().catch(() => undefined)
  return parseSmartConfiguration(body)
}
