// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { fakeFetch } from './helpers/fake-fetch'
import { useTestEnv } from './helpers/test-env'
import { executeFhirRequest, type FhirTarget } from '../src/lib/fhir-request-pipeline'

const UPSTREAM = 'http://undeclared.test/fhir'
const originalFetch = globalThis.fetch
const asked: string[] = []

const resource = (type: string, ...params: string[]) => ({ type, interaction: [{ code: 'search-type' }], searchParam: params.map((name) => ({ name, type: 'reference' })) })
const metadata = {
  resourceType: 'CapabilityStatement', status: 'active', fhirVersion: '4.0.1',
  rest: [{ mode: 'server', resource: [resource('Observation', 'code'), resource('Condition', 'subject'), resource('Task', 'code'), resource('Practitioner', 'name')] }],
}

const target: FhirTarget = {
  serverInfo: { name: 'undeclared', url: UPSTREAM, identifier: 'undeclared-patient', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } },
  serverName: 'undeclared',
  fhirVersion: 'R4',
  upstreamFetch: async (url) => {
    asked.push(url)
    return Response.json({ resourceType: 'Bundle', type: 'searchset', entry: [] })
  },
}

const service = { tokenPayload: { sub: 'service', scope: 'system/*.rs', aud: UPSTREAM }, authHeader: 'Bearer t' }
const search = (resourcePath: string, queryString: string) => executeFhirRequest(target, service, { method: 'GET', resourcePath, queryString, headers: new Headers() })

describe('a search whose patient filter the upstream server does not declare', () => {
  useTestEnv({ CONSENT_ENABLED: 'false' })
  beforeEach(() => {
    asked.length = 0
    globalThis.fetch = fakeFetch(() => Response.json(metadata))
  })
  afterEach(() => { globalThis.fetch = originalFetch })

  it.serial.each([
    ['Observation', '?patient=p1&code=x', 'patient'],
    ['Observation', '?subject=Patient/p1', 'subject'],
    ['Observation', '?subject:Patient.identifier=mrn', 'subject:Patient.identifier'],
    ['Condition', '?subject=Patient/p1&patient=p1', 'patient'],
    ['Task', '?patient=p1', 'patient'],
  ])('is refused instead of answered with every patient\'s records: %s%s', async (type, query, lost) => {
    const { status, body } = await search(type, query)
    expect(status).toBe(400)
    expect(body).toMatchObject({ resourceType: 'OperationOutcome', issue: [{ code: 'not-supported' }] })
    expect(JSON.stringify(body)).toContain(lost)
    expect(asked).toEqual([])
  })

  it.serial('still runs without other undeclared parameters, and names them', async () => {
    const { status, headers } = await search('Condition', '?subject=Patient/p1&unknown=x')
    expect(status).toBe(200)
    expect(headers['x-proxy-stripped-params']).toBe('unknown')
    expect(new URL(asked[0] ?? '').search).toBe('?subject=Patient%2Fp1')
  })

  it.serial('still runs for a type that holds no patient\'s records', async () => {
    expect((await search('Practitioner', '?patient=p1')).status).toBe(200)
  })
})
