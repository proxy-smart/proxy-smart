// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { elapsedUntil, errorCode, fhir, leaks, patientManifest, userToken, type RecordManifest, type Tokens } from './client'
import { CONSENT_A, PATIENT_A, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const SYNC_BOUND_MS = SHARED_SYNC_INTERVAL_MS + 1_500
const PATIENT = `Patient/${PATIENT_A.patientId}`

describe.skipIf(!live)('consent withdrawn through one node', () => {
  const env = () => requireStack(live)
  let patient: Tokens
  let doctor: Tokens
  let consent: Record<string, unknown>
  let manifest: RecordManifest

  const doctorReads = async (node: string) => (await fhir(env(), node, doctor.accessToken, PATIENT)).status
  const setStatus = (node: string, status: string) =>
    fhir(env(), node, patient.accessToken, `Consent/${CONSENT_A}`, { method: 'PUT', body: { ...consent, status } })

  beforeAll(async () => {
    manifest = await patientManifest(env(), seeded(PATIENT_A), PATIENT_A.patientId)
    patient = await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    doctor = await userToken(env(), env().nodes[1], seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    const read = await fhir(env(), env().nodes[0], patient.accessToken, `Consent/${CONSENT_A}`)
    if (read.status !== 200 || !isRecord(read.body)) throw new Error(`Patient A cannot read ${CONSENT_A}: ${read.status}`)
    consent = read.body
  })

  afterAll(async () => {
    await setStatus(env().nodes[0], 'active')
    await elapsedUntil(async () => (await doctorReads(env().nodes[0])) === 200 && (await doctorReads(env().nodes[1])) === 200, SYNC_BOUND_MS)
  })

  it.serial('lets the practitioner the Consent names read the patient on both nodes (control)', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, doctor.accessToken, PATIENT)
      expect(res.status, `${node}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200)
    }
  })

  it.serial(`blocks the practitioner's next request on the node that took the withdrawal, and on the other node within ${SYNC_BOUND_MS} ms`, async () => {
    const [n1, n2] = env().nodes
    expect((await setStatus(n1, 'inactive')).status).toBe(200)
    const next = await fhir(env(), n1, doctor.accessToken, PATIENT)
    expect(next.status).toBe(403)
    expect(errorCode(next.body)).toBe('consent_denied')
    const elapsed = await elapsedUntil(async () => (await doctorReads(n2)) === 403, SYNC_BOUND_MS)
    expect(elapsed).toBeLessThanOrEqual(SYNC_BOUND_MS)
  })

  it.serial('keeps the practitioner out of searches while the consent stays withdrawn', async () => {
    for (const node of env().nodes) {
      const search = await fhir(env(), node, doctor.accessToken, `Observation?patient=${PATIENT_A.patientId}`)
      expect(search.status).toBeOneOf([200, 403])
      expect(leaks(manifest, search), node).toEqual([])
    }
  })

  it.serial(`restores access on both nodes within ${SYNC_BOUND_MS} ms of the consent being granted again`, async () => {
    expect((await setStatus(env().nodes[1], 'active')).status).toBe(200)
    expect(await doctorReads(env().nodes[1])).toBe(200)
    expect(await elapsedUntil(async () => (await doctorReads(env().nodes[0])) === 200, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
  })
})
