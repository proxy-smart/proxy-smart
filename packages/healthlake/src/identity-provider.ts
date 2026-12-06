// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { discoverEndpoints } from '@babelfhir-ts/smart-auth'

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

const PASSED_THROUGH = [
  'issuer', 'jwks_uri', 'authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'introspection_endpoint',
  'revocation_endpoint', 'grant_types_supported', 'token_endpoint_auth_methods_supported',
  'token_endpoint_auth_signing_alg_values_supported', 'scopes_supported',
] as const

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
  const smart = await discoverEndpoints(fhirBaseUrl.replace(/\/+$/, ''), options.fetchFn ?? globalThis.fetch.bind(globalThis))
  if (!smart.issuer || !smart.jwks_uri) throw new Error(`${fhirBaseUrl} publishes no issuer or jwks_uri in its SMART configuration`)
  const metadata: Record<string, unknown> = {}
  for (const key of PASSED_THROUGH) if (smart[key] !== undefined) metadata[key] = smart[key]
  metadata.capabilities = [...new Set([...(smart.capabilities ?? []), ...(v2 ? ['permission-v2'] : [])])]
  return {
    AuthorizationStrategy: v2 ? 'SMART_ON_FHIR' : 'SMART_ON_FHIR_V1',
    FineGrainedAuthorizationEnabled: true,
    IdpLambdaArn: idpLambdaArn,
    Metadata: JSON.stringify(metadata),
  }
}
