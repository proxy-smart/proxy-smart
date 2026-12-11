// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord, optionalString, stringArray } from '@proxy-smart/guards'
import { verifiableSmartConfiguration } from './smart-configuration'

/** HealthLake's `IdentityProviderConfiguration` for a SMART-enabled data store. */
export interface HealthLakeIdentityProviderConfiguration {
  AuthorizationStrategy: 'SMART_ON_FHIR' | 'SMART_ON_FHIR_V1'
  FineGrainedAuthorizationEnabled: boolean
  IdpLambdaArn: string
  /** A JSON string, as HealthLake takes it. */
  Metadata: string
}

export interface IdentityProviderOptions {
  /** SMART v2 scopes (`patient/Observation.rs`) besides v1. Default true. */
  v2?: boolean
  fetchFn?: typeof fetch
}

/** The SMART configuration fields HealthLake reads; it refuses a data store without code_challenge_methods_supported. */
const PASSED_THROUGH = [
  'issuer', 'jwks_uri', 'authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'introspection_endpoint',
  'revocation_endpoint', 'registration_endpoint', 'management_endpoint', 'grant_types_supported',
  'response_types_supported', 'code_challenge_methods_supported', 'token_endpoint_auth_methods_supported',
  'token_endpoint_auth_signing_alg_values_supported', 'scopes_supported',
] as const

const APP_STATE = 'smart-app-state'

/** The app state endpoint SMART lists under associated_endpoints, which HealthLake reads as smart_app_state_endpoint. */
function appStateEndpoint(associated: unknown): string | undefined {
  if (!Array.isArray(associated)) return undefined
  for (const entry of associated) {
    if (!isRecord(entry)) continue
    const url = optionalString(entry.url)
    if (url && stringArray(entry.capabilities)?.includes(APP_STATE)) return url
  }
  return undefined
}

/**
 * The identity provider configuration that points a HealthLake data store at a Proxy Smart, built
 * from the SMART configuration Proxy Smart publishes for `fhirBaseUrl` rather than copied by hand.
 */
export async function healthLakeIdentityProvider(
  fhirBaseUrl: string,
  idpLambdaArn: string,
  options: IdentityProviderOptions = {},
): Promise<HealthLakeIdentityProviderConfiguration> {
  const v2 = options.v2 ?? true
  const smart = await verifiableSmartConfiguration(fhirBaseUrl, options.fetchFn ?? globalThis.fetch.bind(globalThis))
  if (!smart.code_challenge_methods_supported?.length) {
    throw new Error(`${fhirBaseUrl} publishes no code_challenge_methods_supported, which HealthLake requires`)
  }
  const metadata: Record<string, unknown> = {}
  for (const key of PASSED_THROUGH) if (smart[key] !== undefined) metadata[key] = smart[key]
  const appState = appStateEndpoint(smart.associated_endpoints)
  if (appState) metadata.smart_app_state_endpoint = appState
  // HealthLake refuses smart-app-state without its endpoint.
  const capabilities = (smart.capabilities ?? []).filter((c) => c !== APP_STATE || appState)
  metadata.capabilities = [...new Set([...capabilities, ...(v2 ? ['permission-v2'] : [])])]
  return {
    AuthorizationStrategy: v2 ? 'SMART_ON_FHIR' : 'SMART_ON_FHIR_V1',
    FineGrainedAuthorizationEnabled: true,
    IdpLambdaArn: idpLambdaArn,
    Metadata: JSON.stringify(metadata),
  }
}
