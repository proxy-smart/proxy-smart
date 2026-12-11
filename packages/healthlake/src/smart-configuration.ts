// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { fetchSmartConfiguration, type SmartConfiguration } from '@proxy-smart/guards/smart-configuration'

/** A SMART configuration that names the issuer and key set a token is verified against. */
export interface VerifiableSmartConfiguration extends SmartConfiguration {
  issuer: string
  jwks_uri: string
}

export async function verifiableSmartConfiguration(fhirBaseUrl: string, fetchFn: typeof fetch): Promise<VerifiableSmartConfiguration> {
  const smart = await fetchSmartConfiguration(fhirBaseUrl, { fetchFn })
  const issuer = smart?.issuer
  const jwksUri = smart?.jwks_uri
  if (!smart || !issuer || !jwksUri) throw new Error(`${fhirBaseUrl} publishes no issuer or jwks_uri in its SMART configuration`)
  return { ...smart, issuer, jwks_uri: jwksUri }
}
