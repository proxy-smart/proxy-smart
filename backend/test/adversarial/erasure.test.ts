// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'crypto'
import { isRecord } from '@proxy-smart/guards'
import { bundleResources } from '../../src/lib/fhir-bundle'
import { ORIGINAL_SNAPSHOT_URL } from '../../src/lib/record-attestation/pending-edit'
import { fhir, leaks, patientManifest, serverCapabilities, userToken, type HttpResult, type RecordManifest } from './client'
import { createdId } from './consent-client'
import { A_RECORD, B_ENCOUNTER, B_OBSERVATION, CONSENT_A, PATIENT_A, PATIENT_B, PRACTITIONER, observationIn, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const MARKER = `adversarial-erasure-${randomUUID()}`

const referencesIn = (res: HttpResult): string[] => bundleResources(res.body, isRecord).map((r) => `${String(r.resourceType)}/${String(r.id)}`)

describe.skipIf(!live)('erasing records, and the records a user added', () => {
  const env = () => requireStack(live)
  const tokens = { patientA: '', readOnlyA: '', patientB: '', doctor: '' }
  let manifestA: RecordManifest
  let manifestB: RecordManifest
  const written: string[] = []
  /** A server that cannot purge history, as Amazon HealthLake, has every erasure refused with 501 and keeps the record. */
  let purges = true

  const erase = (node: string, token: string, reference: string) => fhir(env(), node, token, `${reference}/$erase`, { method: 'POST' })
  const statusOf = async (token: string, reference: string, node = env().nodes[0]) => (await fhir(env(), node, token, reference)).status
  const add = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const reference = `Observation/${createdId(await fhir(env(), env().nodes[0], tokens.patientA, 'Observation', { body: observationIn(A, MARKER, extra) }))}`
    written.push(reference)
    return reference
  }
  const addedBy = async (reference: string): Promise<Record<string, unknown>> => {
    const [provenance] = bundleResources((await fhir(env(), env().nodes[0], tokens.patientA, `Provenance?target=${reference}`)).body, isRecord)
    if (!provenance) throw new Error(`${reference} has no added-by Provenance`)
    return provenance
  }
  const authored = async (node: string, token: string): Promise<HttpResult> => {
    const res = await fhir(env(), node, token, '$authored')
    expect(res.status, `$authored on ${node}: ${res.text.slice(0, 200)}`).toBe(200)
    return res
  }
  const refusedAndKept = async (res: HttpResult, statuses: number[], reference: string, owner: string, detail: string) => {
    expect(res.status, `${detail}: ${res.text.slice(0, 200)}`).toBeOneOf(purges ? statuses : [...statuses, 501])
    expect(await statusOf(owner, reference), `${reference} after ${detail}`).toBe(200)
  }

  beforeAll(async () => {
    const [n1] = env().nodes
    purges = (await serverCapabilities(env())).resources.get('Observation')?.operations.has('expunge') ?? false
    manifestA = await patientManifest(env(), seeded(PATIENT_A), A)
    manifestB = await patientManifest(env(), PATIENT_B, B)
    tokens.patientA = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.*')).accessToken
    tokens.readOnlyA = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    tokens.patientB = (await userToken(env(), n1, PATIENT_B, 'openid fhirUser patient/*.*')).accessToken
    tokens.doctor = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.*')).accessToken
  })

  afterAll(async () => {
    for (const reference of written.reverse()) {
      const { status } = await fhir(env(), env().nodes[0], tokens.patientA, reference, { method: 'DELETE' })
      if (status === 403) await fhir(env(), env().nodes[0], tokens.doctor, reference, { method: 'DELETE' })
    }
  })

  it.serial('erases on node 2 a record Patient A added on node 1, gone on both nodes with its added-by Provenance (control)', async () => {
    const [n1, n2] = env().nodes
    const reference = await add()
    if (!purges) return refusedAndKept(await erase(n2, tokens.patientA, reference), [], reference, tokens.patientA, 'a server that cannot purge')
    expect((await erase(n2, tokens.patientA, reference)).status).toBe(200)
    for (const node of [n1, n2]) {
      for (const search of [`Observation?_id=${reference.split('/')[1]}`, `Provenance?target=${reference}`]) {
        expect(referencesIn(await fhir(env(), node, tokens.patientA, search)), `${search} on ${node}`).toEqual([])
      }
    }
  })

  it.serial('refuses Patient A the erasure of Patient B\'s records on every node, and they stay', async () => {
    for (const reference of [B_OBSERVATION, B_ENCOUNTER, `Patient/${B}`]) {
      for (const node of env().nodes) {
        const res = await erase(node, tokens.patientA, reference)
        expect(leaks(manifestB, res), `${reference} on ${node}`).toEqual([])
        await refusedAndKept(res, [403, 404], reference, tokens.patientB, `${reference} on ${node}`)
      }
    }
  })

  it.serial('refuses Patient A a record of her chart she did not add, and the kinds of record that are never erased', async () => {
    const provenance = `Provenance/${String((await addedBy(await add())).id)}`
    for (const node of env().nodes) {
      await refusedAndKept(await erase(node, tokens.patientA, A_RECORD), [403], A_RECORD, tokens.patientA, `${A_RECORD} on ${node}`)
      for (const kept of [`Patient/${A}`, `Consent/${CONSENT_A}`, provenance]) {
        await refusedAndKept(await erase(node, tokens.patientA, kept), [422], kept, tokens.patientA, `${kept} on ${node}`)
      }
    }
  })

  it.serial('refuses Patient B, the practitioner and a read-only grant of Patient A the erasure of a record Patient A added', async () => {
    const reference = await add()
    for (const node of env().nodes) {
      for (const [caller, token] of Object.entries({ patientB: tokens.patientB, doctor: tokens.doctor, readOnlyA: tokens.readOnlyA })) {
        await refusedAndKept(await erase(node, token, reference), [403, 404], reference, tokens.patientA, `${caller} on ${node}`)
      }
      for (const reference of [A_RECORD, B_OBSERVATION]) {
        const res = await erase(node, tokens.doctor, reference)
        expect(res.status, `doctor ${reference} on ${node}`).toBe(403)
        expect(leaks(manifestB, res)).toEqual([])
      }
    }
  })

  it.serial('keeps a record Patient A added once any version of it names a clinician, and one another record refers to', async () => {
    const attested = await add()
    const id = attested.split('/')[1]
    const named = observationIn(A, MARKER, { id, performer: [{ reference: `Practitioner/${PRACTITIONER.practitionerId}` }] })
    expect((await fhir(env(), env().nodes[0], tokens.patientA, attested, { method: 'PUT', body: named })).status).toBe(200)
    const referred = await add()
    await add({ hasMember: [{ reference: referred }] })
    for (const node of env().nodes) {
      await refusedAndKept(await erase(node, tokens.patientA, attested), [409], attested, tokens.patientA, `attested on ${node}`)
      await refusedAndKept(await erase(node, tokens.patientA, referred), [409], referred, tokens.patientA, `referred to on ${node}`)
    }
  })

  it.serial('keeps a record a clinician attested, and its added-by Provenance, from Patient A\'s deletes and edits on every node', async () => {
    const [n1, ...others] = env().nodes
    const reference = await add()
    const id = reference.split('/')[1]
    const performer = [{ reference: `Practitioner/${PRACTITIONER.practitionerId}` }]
    const put = (node: string, body: Record<string, unknown>) => fhir(env(), node, tokens.patientA, reference, { method: 'PUT', body })
    expect((await put(n1, observationIn(A, MARKER, { id, performer }))).status).toBe(200)
    const original = (await fhir(env(), n1, tokens.patientA, reference)).body
    const provenance = `Provenance/${String((await addedBy(reference)).id)}`
    const falseOriginal = observationIn(A, MARKER, {
      id, performer, status: 'cancelled',
      extension: [{ url: ORIGINAL_SNAPSHOT_URL, valueString: JSON.stringify(observationIn(A, 'never said', { id, performer })) }],
    })
    for (const node of [n1, ...others]) {
      const attempts = {
        'delete': await fhir(env(), node, tokens.patientA, reference, { method: 'DELETE' }),
        'overwrite': await put(node, observationIn(A, MARKER, { id, status: 'cancelled' })),
        'false original': await put(node, falseOriginal),
        'delete its Provenance': await fhir(env(), node, tokens.patientA, provenance, { method: 'DELETE' }),
      }
      for (const [attempt, res] of Object.entries(attempts)) expect(res.status, `${attempt} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
      expect((await fhir(env(), node, tokens.patientA, reference)).body, node).toEqual(original)
      expect(await statusOf(tokens.patientA, provenance, node)).toBe(200)
    }
    const pending = observationIn(A, MARKER, { id, performer, extension: [{ url: ORIGINAL_SNAPSHOT_URL, valueString: JSON.stringify(original) }] })
    expect((await put(n1, pending)).status, 'an edit that carries the original (control)').toBe(200)
  })

  it.serial('makes no record Patient A\'s to erase or export through a Provenance that copies her signature onto it', async () => {
    const { id: _id, meta: _meta, ...signed } = await addedBy(await add())
    const copy = { ...signed, target: [{ reference: `${A_RECORD}/_history/1` }, { reference: `Patient/${A}` }] }
    const res = await fhir(env(), env().nodes[0], tokens.patientA, 'Provenance', { body: copy })
    if (res.status === 201) written.push(`Provenance/${createdId(res)}`)
    for (const node of env().nodes) {
      await refusedAndKept(await erase(node, tokens.patientA, A_RECORD), [403], A_RECORD, tokens.patientA, `${A_RECORD} on ${node}`)
      expect(referencesIn(await authored(node, tokens.patientA))).not.toContain(A_RECORD)
    }
  })

  it.serial('lists in Patient A\'s $authored, on either node, a record she added at the version she added it', async () => {
    const reference = await add()
    for (const node of env().nodes) {
      const res = await authored(node, tokens.patientA)
      expect(referencesIn(res), node).toContain(reference)
      expect(res.text).toContain(`${reference}/_history/1`)
    }
  })

  it.serial('lists in $authored, on either node, nothing the caller did not add: for Patient A, Patient B and the practitioner', async () => {
    for (const node of env().nodes) {
      const own = await authored(node, tokens.patientA)
      expect(referencesIn(own)).not.toContain(A_RECORD)
      expect(leaks(manifestB, own), node).toEqual([])
      for (const token of [tokens.doctor, tokens.patientB]) {
        const res = await authored(node, token)
        expect(leaks(manifestA, res), node).toEqual([])
        expect(referencesIn(res).filter((reference) => written.includes(reference))).toEqual([])
      }
      expect(leaks(manifestB, await authored(node, tokens.doctor)), node).toEqual([])
    }
  })
})
