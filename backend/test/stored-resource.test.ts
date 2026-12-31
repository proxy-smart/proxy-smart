// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { lookupStored } from '../src/lib/patient-compartment/stored-resource'

const CONSENT = { resourceType: 'Consent', id: 'c1' }
const outcome = (severity: string) => ({ resourceType: 'OperationOutcome', issue: [{ severity, code: 'processing' }] })

const lookup = (...resources: unknown[]) => lookupStored({
  tokenPayload: {},
  serverId: 'fhir',
  serverName: 'fhir',
  serverUrl: 'https://fhir.test/R4',
  resourcePath: 'Consent/c1',
  method: 'PUT',
  authHeader: 'Bearer t',
  upstreamFetch: async () => Response.json({ resourceType: 'Bundle', type: 'searchset', entry: resources.map((resource) => ({ resource })) }),
}, 'Consent', 'c1', 'test lookup')

describe('looking a stored record up by its id', () => {
  it('reads past a remark the server adds about the search, as HealthLake does on _format', async () => {
    expect(await lookup(outcome('warning'))).toEqual({ status: 'absent' })
    expect(await lookup(outcome('information'), CONSENT)).toEqual({ status: 'found', resource: CONSENT })
  })

  it('takes an error or another record in the answer as no proof that the record is absent', async () => {
    expect(await lookup(outcome('error'))).toEqual({ status: 'unverifiable' })
    expect(await lookup(outcome('warning'), { resourceType: 'Consent', id: 'other' })).toEqual({ status: 'unverifiable' })
    expect(await lookup({ resourceType: 'OperationOutcome' })).toEqual({ status: 'unverifiable' })
  })
})
