// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { healthLakeIdentityProvider } from './identity-provider'

const [fhirBaseUrl, lambdaArn, ...flags] = process.argv.slice(2)
if (!fhirBaseUrl || !lambdaArn) {
  console.error('usage: bun src/cli.ts <proxy-smart-fhir-base-url> <token-validation-lambda-arn> [--v1]')
  process.exit(2)
}
const config = await healthLakeIdentityProvider(fhirBaseUrl, lambdaArn, { v2: !flags.includes('--v1') })
process.stdout.write(`${JSON.stringify(config, null, 2)}\n`)
