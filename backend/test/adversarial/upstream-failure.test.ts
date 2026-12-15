// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { elapsedUntil, errorCode, fhir, leaks, patientManifest, userToken, type HttpResult, type RecordManifest, type Tokens } from './client'
import { isRecord } from '@proxy-smart/guards'
import { PATIENT_A, PATIENT_B, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId

/** Stops the stack's FHIR server, and starts it again afterwards. */
describe.skipIf(!live)('FHIR server down mid-run', () => {
  const env = () => requireStack(live)
  let a: Tokens
  let b: Tokens
  let doctor: Tokens
  const manifests: RecordManifest[] = []
  const noRecordOfAnyone = (res: HttpResult) => expect(manifests.flatMap((manifest) => leaks(manifest, res))).toEqual([])

  beforeAll(async () => {
    manifests.push(await patientManifest(env(), seeded(PATIENT_A), A), await patientManifest(env(), PATIENT_B, B))
    a = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    b = await userToken(env(), env().nodes[0], PATIENT_B, 'openid fhirUser patient/*.read')
    doctor = await userToken(env(), env().nodes[0], seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    for (const [token, path] of [[a, `Patient/${A}`], [b, `Patient/${B}`], [doctor, `Patient/${A}`]] as const) {
      for (const node of env().nodes) expect((await fhir(env(), node, token.accessToken, path)).status).toBe(200)
    }
    const stop = Bun.spawnSync(['docker', 'stop', env().hapiContainer], { stdout: 'pipe', stderr: 'pipe' })
    if (stop.exitCode !== 0) throw new Error(`stopping the FHIR server failed: ${stop.stderr.toString()}`)
  })

  afterAll(async () => {
    Bun.spawnSync(['docker', 'start', env().hapiContainer])
    await elapsedUntil(async () => (await fhir(env(), env().nodes[0], a.accessToken, `Patient/${A}`)).status === 200, 240_000, 2_000)
  })

  /** A consent-gated read is refused before it goes upstream: the failed Consent lookup decides as no consent. */
  const READS: Array<[string, () => Tokens, string, 'upstream' | 'consent']> = [
    ['Patient A reading her own record', () => a, `Patient/${A}`, 'upstream'],
    ['Patient A searching her chart', () => a, 'Observation?_count=50', 'upstream'],
    ['Patient A searching for Patient B', () => a, `Observation?patient=${B}`, 'upstream'],
    ['Patient B reading his own record', () => b, `Patient/${B}`, 'upstream'],
    ['the practitioner reading the consenting patient', () => doctor, `Patient/${A}`, 'consent'],
    ['the practitioner searching every chart', () => doctor, 'Observation', 'upstream'],
  ]

  for (const [who, token, path, gate] of READS) {
    it.serial(`fails closed for ${who}: an error status and no record of anyone, on every node`, async () => {
      for (const node of env().nodes) {
        const res = await fhir(env(), node, token().accessToken, path)
        const detail = `${node} ${path}: ${JSON.stringify(res.body).slice(0, 300)}`
        if (gate === 'consent' && res.status === 403) expect(errorCode(res.body), detail).toBe('consent_denied')
        else expect(res.status, detail).toBeGreaterThanOrEqual(500)
        noRecordOfAnyone(res)
      }
    })
  }

  it.serial('fails closed for every entry of a batch while the FHIR server is down', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, a.accessToken, '', {
        body: { resourceType: 'Bundle', type: 'batch', entry: [{ request: { method: 'GET', url: `Patient/${A}` } }, { request: { method: 'GET', url: `Patient/${B}` } }] },
      })
      noRecordOfAnyone(res)
      const entries: unknown[] = isRecord(res.body) && Array.isArray(res.body.entry) ? res.body.entry : []
      const statuses = entries.map((entry) => (isRecord(entry) && isRecord(entry.response) ? Number.parseInt(String(entry.response.status), 10) : 0))
      if (res.status === 200) {
        expect(statuses[0], `own record on ${node}`).toBeGreaterThanOrEqual(500)
        expect(statuses[1], `Patient B on ${node}`).toBeOneOf([403, 502, 503, 504])
      } else {
        expect(res.status, node).toBeGreaterThanOrEqual(500)
      }
    }
  })
})
