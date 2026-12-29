// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { applyEnv, overrideEnv } from './helpers/test-env'

const FIRST = 'http://hapi-one:8080/fhir'
const SECOND = 'http://hapi-two:8080/fhir'
const dataDir = mkdtempSync(join(tmpdir(), 'fhir-server-env-identifiers-'))
const savedEnv = overrideEnv({ DATA_DIR: dataDir, FHIR_SERVER_BASE: `${FIRST}, ${SECOND}/` })

const realFhirUtils = await import('../src/lib/fhir-utils')
mock.module('@/lib/fhir-utils', () => ({
  ...realFhirUtils,
  getFHIRServerInfo: async () => ({ fhirVersion: 'R4', serverName: 'HAPI FHIR Server', serverVersion: '8.12.0', supported: true }),
  clearMetadataCache: () => {},
}))

const store = await import('../src/lib/fhir-server-store')

afterAll(() => {
  applyEnv(savedEnv)
  rmSync(dataDir, { recursive: true, force: true })
})

describe('two env-configured FHIR servers running the same software', () => {
  it('registers both without trailing slashes, the second under a suffixed id', async () => {
    const servers = await store.getAllServers()
    expect(servers.map((s) => [s.identifier, s.url])).toEqual([['hapi-fhir-server', FIRST], ['hapi-fhir-server-1', SECOND]])
  })
})
