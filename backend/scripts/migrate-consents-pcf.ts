#!/usr/bin/env bun
// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Value } from '@sinclair/typebox/value'
import { formatMigrationReport, migrateServerConsents, migrationServer, unknownServerMessage } from '../src/lib/consent/pcf-migration'
import { loadRuntimeConfig } from '../src/lib/runtime-config'
import { getServiceAccountAdmin } from '../src/lib/service-account-admin'
import { parseJson } from '../src/lib/type-guards'
import { ConsentKindsSchema, type ConsentKind } from '../src/schemas/consent'

const USAGE = `Usage: bun run consent:migrate-pcf [--server <name>] [--kinds <file.json>] [--apply]

Maps the Consents stored on a FHIR server to the IHE PCF shape. Without --apply it only
prints what it would change. --server names a registered FHIR server; the default server
otherwise. --kinds names a JSON array of per-kind terms (category, policyUri, sourceTitle,
document) for Consents other products write. A deployed proxy runs the same mapping
through POST /admin/consent/migrate-pcf.`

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
const apply = values.apply === true
const server = await migrationServer(values.server)
if (!server) {
  console.error(unknownServerMessage(values.server))
  process.exit(1)
}
const migration = await migrateServerConsents(server, { kinds, apply })

console.log(`Consents on ${migration.server.name} (${migration.server.url}) mapped to the PCF shape${apply ? '' : ', dry run'}\n`)
console.log(formatMigrationReport(migration.report, apply))
process.exit(migration.report.failed.length > 0 ? 1 : 0)
