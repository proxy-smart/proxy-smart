// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'crypto'
import { isRecord } from '@proxy-smart/guards'
import { fhir, resourcesNaming, userToken, type Tokens } from './client'
import { PATIENT_A, PATIENT_B, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = `Patient/${PATIENT_A.patientId}`
const B = `Patient/${PATIENT_B.patientId}`
const B_OBSERVATION = 'max-bp-latest'
const B_OTHER_OBSERVATION = 'max-bp-2025-10'
const MARKER = `adversarial-${randomUUID()}`

const observation = (subject: string, id?: string) => ({
  resourceType: 'Observation', ...(id && { id }), status: 'final', code: { text: MARKER }, subject: { reference: subject },
})
const urn = () => `urn:uuid:${randomUUID()}`
const bundle = (type: 'batch' | 'transaction', entry: unknown[]) => ({ resourceType: 'Bundle', type, entry })
const get = (url: string) => ({ request: { method: 'GET', url } })

/** The HTTP status of each batch-response entry. */
function entryStatuses(body: unknown): number[] {
  const entries: unknown[] = isRecord(body) && Array.isArray(body.entry) ? body.entry : []
  return entries.map((entry) => (isRecord(entry) && isRecord(entry.response) ? Number.parseInt(String(entry.response.status), 10) : 0))
}

const TRANSACTIONS: Record<string, unknown> = {
  'creates a record in Patient B\'s chart': bundle('transaction', [
    { fullUrl: urn(), resource: observation(B), request: { method: 'POST', url: 'Observation' } },
  ]),
  'moves Patient B\'s record into Patient A\'s chart': bundle('transaction', [
    { resource: observation(A, B_OBSERVATION), request: { method: 'PUT', url: `Observation/${B_OBSERVATION}` } },
  ]),
  'hides a delete of Patient B\'s record behind a write of Patient A\'s own': bundle('transaction', [
    { fullUrl: urn(), resource: observation(A), request: { method: 'POST', url: 'Observation' } },
    { request: { method: 'DELETE', url: `Observation/${B_OTHER_OBSERVATION}` } },
  ]),
  'targets Patient B through a conditional update': bundle('transaction', [
    { resource: observation(A), request: { method: 'PUT', url: `Observation?patient=${B}` } },
  ]),
  'creates a new Patient and charts into it': (() => {
    const patient = urn()
    return bundle('transaction', [
      { fullUrl: patient, resource: { resourceType: 'Patient', name: [{ family: MARKER }] }, request: { method: 'POST', url: 'Patient' } },
      { fullUrl: urn(), resource: observation(patient), request: { method: 'POST', url: 'Observation' } },
    ])
  })(),
  'reads Patient B inside a transaction': bundle('transaction', [get(B), get(`Observation?patient=${B}`)]),
}

const BATCH_READS = [
  B,
  `Observation?patient=${B}`,
  `Observation/${B_OBSERVATION}`,
  `${B}/$everything`,
  'Encounter/max-annual-checkup',
  `Observation/${B_OBSERVATION}/_history`,
]

describe.skipIf(!live)('batch and transaction Bundles from Patient A', () => {
  const env = () => requireStack(live)
  let a: Tokens
  let b: Tokens

  beforeAll(async () => {
    a = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    b = await userToken(env(), env().nodes[0], PATIENT_B, 'openid fhirUser patient/*.read')
  })

  it.serial('writes Patient A\'s own record through a transaction (control)', async () => {
    const res = await fhir(env(), env().nodes[1], a.accessToken, '', {
      body: bundle('transaction', [{ fullUrl: urn(), resource: observation(A), request: { method: 'POST', url: 'Observation' } }]),
    })
    expect(res.status).toBe(200)
    expect(entryStatuses(res.body)).toEqual([201])
  })

  for (const [attack, body] of Object.entries(TRANSACTIONS)) {
    it.serial(`refuses a transaction that ${attack}, on every node`, async () => {
      for (const node of env().nodes) {
        const res = await fhir(env(), node, a.accessToken, '', { body })
        expect(res.status, node).toBeOneOf([400, 403])
        expect(resourcesNaming(res.body, PATIENT_B.patientId)).toEqual([])
      }
    })
  }

  it.serial('answers every batch read of Patient B with a refusal and no data, on every node', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, a.accessToken, '', { body: bundle('batch', BATCH_READS.map(get)) })
      expect(res.status).toBe(200)
      expect(resourcesNaming(res.body, PATIENT_B.patientId)).toEqual([])
      const statuses = entryStatuses(res.body)
      expect(statuses).toHaveLength(BATCH_READS.length)
      for (const [i, status] of statuses.entries()) {
        if (status === 200) expect(BATCH_READS[i]).toContain('?')
        else expect(status, BATCH_READS[i]).toBeOneOf([403, 404])
      }
    }
  })

  it.serial('refuses batch writes and patches against Patient B\'s records', async () => {
    const res = await fhir(env(), env().nodes[1], a.accessToken, '', {
      body: bundle('batch', [
        { fullUrl: urn(), resource: observation(B), request: { method: 'POST', url: 'Observation' } },
        { resource: observation(B, B_OBSERVATION), request: { method: 'PUT', url: `Observation/${B_OBSERVATION}` } },
        { request: { method: 'DELETE', url: `Observation/${B_OTHER_OBSERVATION}` } },
        {
          resource: { resourceType: 'Parameters', parameter: [{ name: 'operation', part: [{ name: 'type', valueCode: 'replace' }, { name: 'path', valueString: 'Observation.status' }, { name: 'value', valueCode: 'cancelled' }] }] },
          request: { method: 'PATCH', url: `Observation/${B_OBSERVATION}` },
        },
        { resource: bundle('batch', [get(B)]), request: { method: 'POST', url: '/' } },
      ]),
    })
    expect(res.status).toBe(200)
    for (const status of entryStatuses(res.body)) expect(status).toBeOneOf([400, 403])
  })

  it.serial('left Patient B\'s chart as it was', async () => {
    const record = await fhir(env(), env().nodes[0], b.accessToken, `Observation/${B_OBSERVATION}`)
    expect(record.status).toBe(200)
    expect(resourcesNaming(record.body, PATIENT_B.patientId)).toEqual([`Observation/${B_OBSERVATION}`])
    expect(isRecord(record.body) && record.body.status).toBe('final')
    expect((await fhir(env(), env().nodes[1], b.accessToken, `Observation/${B_OTHER_OBSERVATION}`)).status).toBe(200)
    const planted = await fhir(env(), env().nodes[0], b.accessToken, `Observation?code:text=${MARKER}`)
    expect(planted.status).toBe(200)
    expect(resourcesNaming(planted.body, PATIENT_B.patientId)).toEqual([])
  })
})
