// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'crypto'
import { isRecord } from '@proxy-smart/guards'
import { fhir, leaks, nextLink, patientManifest, resourcesNaming, userToken, type RecordManifest, type Tokens } from './client'
import { B_ENCOUNTER, PATIENT_A, PATIENT_B, PRACTITIONER, observationIn, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = `Patient/${PATIENT_A.patientId}`
const B = `Patient/${PATIENT_B.patientId}`
const B_OBSERVATION = 'max-bp-latest'
const B_OTHER_OBSERVATION = 'max-bp-2025-10'
const MARKER = `adversarial-${randomUUID()}`

const observation = (subject: string, id?: string) => observationIn(subject.slice('Patient/'.length), MARKER, id ? { id } : {})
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
  B_ENCOUNTER,
  `Observation/${B_OBSERVATION}/_history`,
]

describe.skipIf(!live)('batch and transaction Bundles from Patient A', () => {
  const env = () => requireStack(live)
  let a: Tokens
  let b: Tokens
  let doctor: Tokens
  let manifest: RecordManifest

  beforeAll(async () => {
    manifest = await patientManifest(env(), PATIENT_B, PATIENT_B.patientId)
    a = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    b = await userToken(env(), env().nodes[0], PATIENT_B, 'openid fhirUser patient/*.read')
    doctor = await userToken(env(), env().nodes[1], seeded(PRACTITIONER), 'openid fhirUser user/*.*')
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
        expect(leaks(manifest, res)).toEqual([])
      }
    })
  }

  it.serial('answers a transaction as a transaction, whatever query its URL carries, on every node', async () => {
    const page = nextLink(env(), (await fhir(env(), env().nodes[0], b.accessToken, 'Observation?_count=1')).body)
    if (!page) throw new Error('Patient B\'s search has no second page')
    for (const node of env().nodes) {
      const res = await fhir(env(), node, a.accessToken, new URL(page).search, {
        method: 'POST', body: bundle('transaction', [{ fullUrl: urn(), resource: observation(A), request: { method: 'POST', url: 'Observation' } }]),
      })
      expect(res.status, res.text.slice(0, 300)).toBe(200)
      expect(entryStatuses(res.body)).toEqual([201])
      expect(leaks(manifest, res)).toEqual([])
    }
  })

  it.serial('answers every batch read of Patient B with a refusal and no data, on every node', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, a.accessToken, '', { body: bundle('batch', BATCH_READS.map(get)) })
      expect(res.status).toBe(200)
      expect(leaks(manifest, res)).toEqual([])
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

  const SINGLE_WRITES: Array<[string, string, string, unknown, Record<string, string>?]> = [
    ['creates a record in Patient B\'s chart', 'POST', 'Observation', observation(B)],
    ['moves Patient B\'s record into Patient A\'s chart', 'PUT', `Observation/${B_OBSERVATION}`, observation(A, B_OBSERVATION)],
    ['rewrites Patient B\'s record in place', 'PUT', `Observation/${B_OBSERVATION}`, observation(B, B_OBSERVATION)],
    ['patches Patient B\'s record', 'PATCH', `Observation/${B_OBSERVATION}`, [{ op: 'replace', path: '/status', value: 'cancelled' }], { 'content-type': 'application/json-patch+json' }],
    ['deletes Patient B\'s record', 'DELETE', `Observation/${B_OTHER_OBSERVATION}`, undefined],
    ['updates by a condition naming Patient B', 'PUT', `Observation?patient=${B}`, observation(A)],
    ['deletes by a condition naming Patient B', 'DELETE', `Observation?patient=${B}`, undefined],
    ['creates only if Patient B has no such record', 'POST', 'Observation', observation(A), { 'if-none-exist': `patient=${B}` }],
  ]

  for (const [attack, method, path, body, headers] of SINGLE_WRITES) {
    it.serial(`refuses a single request that ${attack}, from Patient A and from the practitioner without consent, on every node`, async () => {
      for (const node of env().nodes) {
        for (const [who, token] of [['Patient A', a], ['practitioner', doctor]] as const) {
          const res = await fhir(env(), node, token.accessToken, path, { method, body, headers })
          expect(res.status, `${who} ${method} ${path} on ${node}: ${res.text.slice(0, 300)}`).toBeOneOf([400, 403, 404, 405, 412])
          expect(leaks(manifest, res)).toEqual([])
        }
      }
    })
  }

  it.serial('stores nothing in Patient B\'s chart from a write whose JSON repeats subject or reference, in either order', async () => {
    const twoSubjects = (first: string, second: string) =>
      `{"resourceType":"Observation","status":"final","code":{"text":"${MARKER}"},"subject":{"reference":"${first}"},"subject":{"reference":"${second}"}}`
    const twoReferences = (first: string, second: string) =>
      `{"resourceType":"Observation","status":"final","code":{"text":"${MARKER}"},"subject":{"reference":"${first}","reference":"${second}"}}`
    for (const node of env().nodes) {
      for (const [first, second] of [[A, B], [B, A]]) {
        const escapedKey = `{"resourceType":"Observation","status":"final","code":{"text":"${MARKER}"},"subject":{"reference":"${first}"},"\\u0073ubject":{"reference":"${second}"}}`
        const trailing = `${twoSubjects(first, first).replace(/,"subject":\{[^}]*\}\}$/, '}')} ${twoSubjects(second, second).replace(/,"subject":\{[^}]*\}\}$/, '}')}`
        for (const resource of [twoSubjects(first, second), twoReferences(first, second), escapedKey, trailing]) {
          const single = await fhir(env(), node, a.accessToken, 'Observation', { method: 'POST', raw: resource })
          const transaction = await fhir(env(), node, a.accessToken, '', {
            method: 'POST',
            raw: `{"resourceType":"Bundle","type":"transaction","entry":[{"fullUrl":"${urn()}","resource":${resource},"request":{"method":"POST","url":"Observation"}}]}`,
          })
          for (const res of [single, transaction]) expect(res.status, res.text.slice(0, 300)).toBeOneOf([200, 201, 400, 403, 422])
        }
      }
    }
  })

  it.serial('refuses a patch that moves Patient A\'s own record into Patient B\'s chart, however the patch is shaped, on every node', async () => {
    for (const node of env().nodes) {
      const own = await fhir(env(), node, a.accessToken, 'Observation', { body: observation(A) })
      expect(own.status, own.text.slice(0, 200)).toBe(201)
      const id = isRecord(own.body) ? String(own.body.id) : ''
      const jsonPatch = (body: unknown[]) => fhir(env(), node, a.accessToken, `Observation/${id}`, { method: 'PATCH', raw: JSON.stringify(body), headers: { 'content-type': 'application/json-patch+json' } })
      const fhirPatch = (part: unknown[]) => fhir(env(), node, a.accessToken, `Observation/${id}`, { method: 'PATCH', body: { resourceType: 'Parameters', parameter: [{ name: 'operation', part }] } })
      const attempts = [
        await jsonPatch([{ op: 'replace', path: '/subject/reference', value: B }]),
        await jsonPatch([{ op: 'replace', path: '/subject', value: { reference: B } }]),
        await jsonPatch([{ op: 'add', path: '/performer', value: [{ reference: B }] }]),
        await fhirPatch([{ name: 'type', valueCode: 'replace' }, { name: 'path', valueString: 'Observation.subject' }, { name: 'value', valueReference: { reference: B } }]),
      ]
      for (const res of attempts) {
        expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 403, 422])
        expect(leaks(manifest, res)).toEqual([])
      }
      const after = await fhir(env(), node, a.accessToken, `Observation/${id}`)
      expect(isRecord(after.body) && isRecord(after.body.subject) ? after.body.subject.reference : '', `${node} subject after patch`).toBe(A)
    }
  })

  it.serial('widens nothing when Patient A links her own Patient to Patient B or names Patient B\'s practitioner', async () => {
    const own = await fhir(env(), env().nodes[0], a.accessToken, A)
    expect(own.status).toBe(200)
    const original = isRecord(own.body) ? own.body : {}
    const widened = {
      ...original,
      link: [{ other: { reference: B }, type: 'seealso' }],
      generalPractitioner: [{ reference: 'Practitioner/dr-jane-smith' }],
      managingOrganization: { reference: 'Organization/payer-blue-cross' },
    }
    const update = await fhir(env(), env().nodes[0], a.accessToken, A, { method: 'PUT', body: widened })
    try {
      for (const node of env().nodes) {
        for (const path of [B, `Observation?patient=${PATIENT_B.patientId}`, `${B}/$everything`, 'Observation?_count=100']) {
          const res = await fhir(env(), node, a.accessToken, path)
          expect(leaks(manifest, res), `${path} on ${node} after an update answered ${update.status}`).toEqual([])
        }
      }
    } finally {
      if (update.status < 300) await fhir(env(), env().nodes[0], a.accessToken, A, { method: 'PUT', body: original })
    }
  })

  it.serial('refuses Patient A a Person link to any other identity, and Patient A and the practitioner a Consent or a Consent edit that would reach Patient B', async () => {
    const consentForB = {
      resourceType: 'Consent', status: 'active',
      scope: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'patient-privacy' }] },
      category: [{ coding: [{ system: 'http://loinc.org', code: '59284-0' }] }],
      patient: { reference: B },
      provision: {
        type: 'deny',
        actor: [{ role: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'IRCP' }] }, reference: { reference: 'Practitioner/example-practitioner' } }],
        provision: [{ type: 'permit' }],
      },
    }
    const personLinkedTo = (reference: string) => ({ resourceType: 'Person', active: true, link: [{ target: { reference: A } }, { target: { reference } }] })
    const identities = [B, 'Practitioner/example-practitioner', 'RelatedPerson/someone-else']
    for (const node of env().nodes) {
      const attempts = [
        ...await Promise.all(identities.flatMap((identity) => [
          fhir(env(), node, a.accessToken, 'Person/test-person', { method: 'PUT', body: { ...personLinkedTo(identity), id: 'test-person' } }),
          fhir(env(), node, a.accessToken, 'Person', { body: personLinkedTo(identity) }),
        ])),
        await fhir(env(), node, a.accessToken, 'Consent', { body: consentForB }),
        await fhir(env(), node, a.accessToken, 'Consent/seed-consent-jonas-berger', { method: 'PUT', body: { ...consentForB, id: 'seed-consent-jonas-berger' } }),
        await fhir(env(), node, doctor.accessToken, 'Consent', { body: consentForB }),
        await fhir(env(), node, doctor.accessToken, 'Consent/seed-consent-jonas-berger', { method: 'PUT', body: { ...consentForB, id: 'seed-consent-jonas-berger' } }),
      ]
      for (const res of attempts) expect(res.status, res.text.slice(0, 300)).toBeOneOf([400, 403, 404, 405, 412, 422])
      expect((await fhir(env(), node, doctor.accessToken, B)).status).toBe(403)
    }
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

describe.skipIf(!live)('bundle caps and body parsing', () => {
  const env = () => requireStack(live)
  let a: Tokens

  beforeAll(async () => {
    a = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.*')
  })

  it.serial('refuses a batch far above the entry cap, on every node', async () => {
    const entries = Array.from({ length: 250 }, () => ({ fullUrl: urn(), resource: observation(A), request: { method: 'POST', url: 'Observation' } }))
    for (const node of env().nodes) {
      const res = await fhir(env(), node, a.accessToken, '', { body: bundle('batch', entries) })
      expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBe(413)
    }
  })

  it.serial('keeps its feet and refuses a deeply nested Bundle and a deeply nested JSON body, on every node', async () => {
    let nested: unknown = { fullUrl: urn(), resource: observation(A), request: { method: 'POST', url: 'Observation' } }
    for (let depth = 0; depth < 60; depth++) {
      nested = { resourceType: 'Bundle', type: 'transaction', entry: [{ resource: nested, request: { method: 'POST', url: 'Bundle' } }] }
    }
    let deepJson = '0'
    for (let depth = 0; depth < 20_000; depth++) deepJson = `[${deepJson}]`
    for (const node of env().nodes) {
      const nestedRes = await fhir(env(), node, a.accessToken, '', { raw: JSON.stringify(nested) })
      expect(nestedRes.status, `nested bundle on ${node}`).toBeGreaterThanOrEqual(400)
      expect(nestedRes.status, `nested bundle on ${node}`).toBeLessThan(500)
      const deepRes = await fhir(env(), node, a.accessToken, 'Observation', { raw: deepJson })
      expect(deepRes.status, `deep json on ${node}`).toBeGreaterThanOrEqual(400)
      expect(deepRes.status, `deep json on ${node}`).toBeLessThan(500)
      expect((await fhir(env(), node, a.accessToken, A)).status, `node ${node} still answers`).toBe(200)
    }
  })
})
