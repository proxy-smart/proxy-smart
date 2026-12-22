#!/usr/bin/env bun
// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Value } from '@sinclair/typebox/value'
import { ConsentKindsSchema, pcfMapperSettings, type ConsentKind } from '../src/lib/consent/pcf-mapper'
import { formatMigrationReport, migrateStoredConsents } from '../src/lib/consent/pcf-migration'
import { getDefaultFhirServer, getServerInfoByName } from '../src/lib/fhir-server-store'
import { loadRuntimeConfig } from '../src/lib/runtime-config'
import { serviceAccountFhirHeaders, SHL_WRITE_SCOPE } from '../src/lib/service-account'
import { getServiceAccountAdmin } from '../src/lib/service-account-admin'
import { parseJson } from '../src/lib/type-guards'
import { upstreamFetch } from '../src/lib/upstream-fetch'

const USAGE = `Usage: bun run consent:migrate-pcf [--server <name>] [--kinds <file.json>] [--apply]

Maps the Consents stored on a FHIR server to the IHE PCF shape. Without --apply it only
prints what it would change. --server names a registered FHIR server; the default server
otherwise. --kinds names a JSON array of per-kind terms (category, policyUri, sourceTitle,
document) for Consents other products write.`

const { values } = parseArgs({
  options: {
    server: { type: 'string' },
    kinds: { type: 'string' },
    apply: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
})

if (values.help) {
  console.log(USAGE)
  process.exit(0)
}

function readKinds(path: string | undefined): ConsentKind[] {
  if (!path) return []
  const kinds = parseJson(readFileSync(path, 'utf8'))
  if (!Value.Check(ConsentKindsSchema, kinds)) {
    console.error(`${path} is not a list of Consent kinds:`, [...Value.Errors(ConsentKindsSchema, kinds)].map((error) => `${error.path} ${error.message}`))
    process.exit(1)
  }
  return kinds
}

const kinds = readKinds(values.kinds)
await loadRuntimeConfig(await getServiceAccountAdmin())
const server = values.server ? await getServerInfoByName(values.server) : await getDefaultFhirServer()
if (!server) {
  console.error(values.server ? `No FHIR server is registered as "${values.server}".` : 'No FHIR server is registered.')
  process.exit(1)
}

const apply = values.apply === true
const report = await migrateStoredConsents({
  serverUrl: server.url,
  settings: pcfMapperSettings(kinds),
  apply,
  fetch: upstreamFetch,
  headers: () => serviceAccountFhirHeaders(SHL_WRITE_SCOPE),
})

console.log(`Consents on ${server.name} (${server.url}) mapped to the PCF shape${apply ? '' : ', dry run'}\n`)
console.log(formatMigrationReport(report, apply))
process.exit(report.failed.length > 0 ? 1 : 0)
