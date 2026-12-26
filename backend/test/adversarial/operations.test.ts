// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isCapabilityStatement } from '../../src/lib/fhir-capability-statement'
import { parseCapabilityStatement } from '../../src/lib/fhir-capabilities'
import { isAdministrativeOperation } from '../../src/lib/fhir-operation-policy'
import { backendToken, clientAssertion, fhir, leaks, patientManifest, publicFhirBase, tokensFrom, userToken, type HttpResult, type RecordManifest } from './client'
import { A_RECORD, B_OBSERVATION, FHIR_SERVER, PATIENT_A, PATIENT_B, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const TYPES = ['Patient', 'Observation']
const PARAMETERS = { resourceType: 'Parameters' }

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
    const metadata = (await fhir(env(), n1, '', 'metadata')).body
    if (!isCapabilityStatement(metadata)) throw new Error('the proxy serves no CapabilityStatement')
    const capabilities = parseCapabilityStatement(metadata, publicFhirBase(env()), FHIR_SERVER)
    const instance: Record<string, string> = { Patient: `Patient/${A}`, Observation: A_RECORD }
    administrative = [
      ...[...capabilities.systemOperations].filter(isAdministrativeOperation).map((name) => `$${name}`),
      ...TYPES.flatMap((type) => [...capabilities.resources.get(type)?.operations ?? []].filter(isAdministrativeOperation)
        .flatMap((name) => [`${type}/$${name}`, `${instance[type]}/$${name}`])),
    ]
  })

  it.serial('refuses every administration operation the FHIR server declares, at the base, a type and an instance, to every caller on every node', async () => {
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
