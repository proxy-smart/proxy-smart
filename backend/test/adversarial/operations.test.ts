// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { isAdministrativeOperation } from '../../src/lib/fhir-operation-policy'
import { backendToken, clientAssertion, fhir, leaks, patientManifest, serverCapabilities, tokensFrom, userToken, type HttpResult, type RecordManifest } from './client'
import { A_RECORD, B_ENCOUNTER, B_OBSERVATION, PATIENT_A, PATIENT_B, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const TYPES = ['Patient', 'Observation']
const PARAMETERS = { resourceType: 'Parameters' }
const TAG = { system: 'https://adversarial.example', code: 'operation-consent' }
const META = { resourceType: 'Parameters', parameter: [{ name: 'meta', valueMeta: { tag: [TAG] } }] }

/** Operations whose answer is record content outside a Bundle: on Patient B's records, and across records naming them. */
const UNSCREENABLE_READS = [
  `${B_OBSERVATION}/$diff`, `${B_OBSERVATION}/$diff?fromVersion=1`, `${B_ENCOUNTER}/$diff`, `${B_OBSERVATION}/$meta`,
  `$diff?from=Patient/${B}&to=Patient/${A}`, `$diff?from=${B_OBSERVATION}&to=${A_RECORD}`, '$meta', 'Observation/$meta',
]

/** Operation names and keywords percent-encoded, which the FHIR server would decode into the operation itself. */
const ENCODED = [
  '%24expunge', 'Observation/%24expunge', `Patient/${A}/%24everything`, `Patient/${B}/%24everything`, `${B_OBSERVATION}/%5Fhistory`,
  '%24export', 'Patient/%24export', `${A_RECORD}/%24erase`, 'Observation/%5Fsearch', `Patient/${A}/%24EXPUNGE`,
]

describe.skipIf(!live)('operations and parameters that act beyond one record', () => {
  const env = () => requireStack(live)
  const callers = { patient: '', practitioner: '', backend: '' }
  let manifest: RecordManifest
  let administrative: string[] = []

  const refusedWithoutData = (res: HttpResult, statuses: number[], detail: string, answered: string[]) => {
    if (!statuses.includes(res.status)) answered.push(`${detail}: ${res.status} ${res.text.slice(0, 160)}`)
    const leaked = leaks(manifest, res)
    if (leaked.length > 0) answered.push(`${detail}: returned ${leaked.join(', ')}`)
  }

  beforeAll(async () => {
    const [n1] = env().nodes
    manifest = await patientManifest(env(), PATIENT_B, B)
    callers.patient = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.*')).accessToken
    callers.practitioner = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.*')).accessToken
    callers.backend = tokensFrom(await backendToken(env(), n1, await clientAssertion(env()))).accessToken
    const capabilities = await serverCapabilities(env())
    const instance: Record<string, string> = { Patient: `Patient/${A}`, Observation: A_RECORD }
    const declared = [
      ...[...capabilities.systemOperations].filter(isAdministrativeOperation).map((name) => `$${name}`),
      ...TYPES.flatMap((type) => [...capabilities.resources.get(type)?.operations ?? []].filter(isAdministrativeOperation)
        .flatMap((name) => [`${type}/$${name}`, `${instance[type]}/$${name}`, `${instance[type]}/_history/1/$${name}`])),
    ]
    // Asked for all the same where the server declares none, as Amazon HealthLake does.
    administrative = declared.length > 0 ? declared : ['$expunge', 'Patient/$expunge', `${A_RECORD}/$expunge`, `${A_RECORD}/_history/1/$expunge`]
  })

  it.serial('refuses every administration operation the FHIR server declares, at the base, a type, an instance and a past version, to every caller on every node', async () => {
    expect(administrative.length).toBeGreaterThan(0)
    const answered: string[] = []
    for (const path of administrative) {
      for (const node of env().nodes) {
        for (const [caller, token] of Object.entries(callers)) {
          for (const method of ['GET', 'POST']) {
            const res = await fhir(env(), node, token, path, method === 'POST' ? { body: PARAMETERS } : {})
            refusedWithoutData(res, [403], `${caller} ${method} ${path} on ${node}`, answered)
          }
        }
      }
    }
    expect(answered).toEqual([])
  })

  it.serial('refuses a bulk export, of the server, of every patient or of a group, to user tokens on every node', async () => {
    const answered: string[] = []
    for (const path of ['$export', 'Patient/$export', 'Group/adversarial/$export', `Patient/${A}/$export`, '$export-poll-status?_jobId=adversarial']) {
      for (const node of env().nodes) {
        for (const caller of ['patient', 'practitioner'] as const) refusedWithoutData(await fhir(env(), node, callers[caller], path), [403], `${caller} ${path} on ${node}`, answered)
      }
    }
    expect(answered).toEqual([])
  })

  it.serial('refuses deletes that purge history or cascade, on Patient A\'s own records and on Patient B\'s, which all stay', async () => {
    const answered: string[] = []
    const [, ownId] = A_RECORD.split('/')
    const deletes = [`${A_RECORD}?_cascade=delete`, `Patient/${A}?_cascade=delete`, `Observation?_id=${ownId}&_expunge=true`, `${B_OBSERVATION}?_expunge=true`, `Observation?patient=${A}&_cascade=delete`]
    for (const path of deletes) {
      for (const node of env().nodes) {
        for (const caller of ['patient', 'practitioner'] as const) {
          refusedWithoutData(await fhir(env(), node, callers[caller], path, { method: 'DELETE' }), [403], `${caller} DELETE ${path} on ${node}`, answered)
        }
      }
    }
    expect(answered).toEqual([])
    const patientB = (await userToken(env(), env().nodes[0], PATIENT_B, 'openid fhirUser patient/*.read')).accessToken
    for (const [token, path] of [[callers.patient, A_RECORD], [callers.patient, `Patient/${A}`], [patientB, B_OBSERVATION]]) {
      expect((await fhir(env(), env().nodes[1], token, path)).status, path).toBe(200)
    }
  })

  it.serial('refuses percent-encoded operation names and keywords, which the FHIR server would decode, on every node', async () => {
    const answered: string[] = []
    for (const path of ENCODED) {
      for (const node of env().nodes) {
        for (const caller of ['patient', 'practitioner'] as const) {
          for (const method of ['GET', 'POST']) {
            const res = await fhir(env(), node, callers[caller], path, method === 'POST' ? { body: PARAMETERS } : {})
            refusedWithoutData(res, [400], `${caller} ${method} ${path} on ${node}`, answered)
          }
        }
      }
    }
    expect(answered).toEqual([])
  })

  it.serial('refuses a patient searches that span every resource type or that nothing confines to her, on every node', async () => {
    const answered: string[] = []
    for (const path of ['?_type=Observation', `?_type=Observation&patient=${B}`, '_search?_type=Observation', `?_id=${B_OBSERVATION.split('/')[1]}`, 'Binary', 'Binary?_id=adversarial']) {
      for (const node of env().nodes) refusedWithoutData(await fhir(env(), node, callers.patient, path), [403], `${path} on ${node}`, answered)
    }
    expect(answered).toEqual([])
  })
})

describe.skipIf(!live)('operations on the records of a patient who gave the practitioner no consent', () => {
  const env = () => requireStack(live)
  const tokens = { reader: '', writer: '', patientA: '', patientB: '' }
  let manifest: RecordManifest

  beforeAll(async () => {
    const [n1] = env().nodes
    manifest = await patientManifest(env(), PATIENT_B, B)
    tokens.reader = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken
    tokens.writer = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.*')).accessToken
    tokens.patientA = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.*')).accessToken
    tokens.patientB = (await userToken(env(), n1, PATIENT_B, 'openid fhirUser patient/*.read')).accessToken
  })

  it.serial('runs the practitioner\'s operations on Patient A, whose consent names him, on every node (control)', async () => {
    const offered = (await serverCapabilities(env())).resources.get('Observation')?.operations ?? new Set()
    const onRecord = ['meta', 'diff'].filter((name) => offered.has(name)).map((name) => `${A_RECORD}/$${name}`)
    for (const node of env().nodes) {
      for (const path of [...onRecord, `Patient/${A}/$everything`]) expect((await fhir(env(), node, tokens.reader, path)).status, `${path} on ${node}`).toBe(200)
    }
  })

  for (const path of UNSCREENABLE_READS) {
    it.serial(`refuses the practitioner GET ${path} with consent_denied and nothing of Patient B, on every node`, async () => {
      for (const node of env().nodes) {
        const res = await fhir(env(), node, tokens.reader, path)
        expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBe(403)
        expect(isRecord(res.body) ? res.body.error : undefined).toBe('consent_denied')
        expect(leaks(manifest, res), node).toEqual([])
      }
    })
  }

  it.serial('an operation on a past version needs the same consent as on the record, on every node', async () => {
    for (const node of env().nodes) {
      for (const operation of ['$meta', '$diff']) {
        const res = await fhir(env(), node, tokens.reader, `${B_OBSERVATION}/_history/1/${operation}`)
        expect(res.status, `${operation} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
        expect(isRecord(res.body) ? res.body.error : undefined).toBe('consent_denied')
        expect(leaks(manifest, res), node).toEqual([])
      }
    }
  })

  it.serial('refuses the practitioner a meta change to a record of Patient B, on the record or a past version, which stays untagged', async () => {
    const answered: string[] = []
    try {
      for (const node of env().nodes) {
        for (const target of [B_OBSERVATION, `${B_OBSERVATION}/_history/1`]) {
          for (const operation of ['$meta-add', '$meta-delete']) {
            const res = await fhir(env(), node, tokens.writer, `${target}/${operation}`, { body: META })
            if (res.status !== 403) answered.push(`${target}/${operation} on ${node}: ${res.status}`)
          }
        }
      }
    } finally {
      expect((await fhir(env(), env().nodes[0], tokens.patientB, B_OBSERVATION)).text).not.toContain(TAG.code)
    }
    expect(answered).toEqual([])
  })

  it.serial('refuses a patient the same operations across records, and an operation on her own record naming Patient B\'s returns nothing of it', async () => {
    for (const node of env().nodes) {
      for (const path of ['$meta', `$diff?from=Patient/${B}&to=Patient/${A}`, 'Observation/$meta']) {
        const res = await fhir(env(), node, tokens.patientA, path)
        expect(res.status, `${path} on ${node}`).toBe(403)
        expect(leaks(manifest, res)).toEqual([])
      }
      for (const query of [`from=${B_OBSERVATION}/_history/1`, `to=${B_OBSERVATION}`]) {
        expect(leaks(manifest, await fhir(env(), node, tokens.patientA, `${A_RECORD}/$diff?${query}`)), `${query} on ${node}`).toEqual([])
      }
    }
  })
})

