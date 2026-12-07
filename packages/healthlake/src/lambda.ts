// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createHealthLakeAuthorizer, type HealthLakeAuthorizerConfig } from './authorizer'

const list = (value: string | undefined): string[] => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean)

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

/** The function's settings, from the environment the deployment gives it. */
export function configFromEnv(): HealthLakeAuthorizerConfig {
  const audience = list(process.env.TOKEN_AUDIENCE)
  return {
    fhirBaseUrl: required('PROXY_SMART_FHIR_BASE_URL'),
    roleArn: required('HEALTHLAKE_ROLE_ARN'),
    datastoreEndpoints: list(process.env.HEALTHLAKE_DATASTORE_ENDPOINTS),
    ...(audience.length > 0 ? { audience } : {}),
  }
}

/** The Lambda entry point HealthLake invokes. */
export const handler = createHealthLakeAuthorizer(configFromEnv())

// HealthLake allows a request under a second, so discovery and the key fetch happen during init.
await handler.prime().catch(() => undefined)
