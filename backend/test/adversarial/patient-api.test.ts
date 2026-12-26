// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { fhir, leaks, patientManifest, send, userToken, type RecordManifest } from './client'
import { PATIENT_A, PATIENT_B, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'
import { b64url, decodePart } from './jwt'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const ACCESS_LOG = '/api/consent/monitoring/access-log'
const NOTIFY = '/api/consent/notify-access-request'
const CONNECTED_APPS = '/api/connected-apps'

describe.skipIf(!live)('patient API routes outside the administration API', () => {
  const env = () => requireStack(live)
  const tokens = { patientA: '', patientB: '', doctor: '', forged: '' }
  let manifestB: RecordManifest

  const call = (node: string, path: string, token: string, init: { method?: string; body?: unknown } = {}) => send(`${node}${path}`, {
    method: init.method ?? 'GET',
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(init.body !== undefined && { 'content-type': 'application/json' }) },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  })

  beforeAll(async () => {
    const [n1] = env().nodes
    manifestB = await patientManifest(env(), PATIENT_B, B)
    tokens.patientA = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    tokens.patientB = (await userToken(env(), n1, PATIENT_B, 'openid fhirUser patient/*.read')).accessToken
    tokens.doctor = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken
    const [header, , signature] = tokens.patientA.split('.')
    tokens.forged = `${header}.${b64url({ ...decodePart(tokens.patientA, 1), fhirUser: `Patient/${B}`, patient: B })}.${signature}`
    for (const node of env().nodes) {
      await fhir(env(), node, tokens.doctor, `Patient/${A}`)
      await fhir(env(), node, tokens.doctor, `Patient/${B}`)
    }
  })

  it.serial('serves each patient her own access log on every node (control)', async () => {
    for (const node of env().nodes) {
      for (const token of [tokens.patientA, tokens.patientB]) expect((await call(node, ACCESS_LOG, token)).status).toBe(200)
    }
  })

  it.serial('shows Patient A nothing of Patient B in her access log, whatever patient the request names, on every node', async () => {
    for (const node of env().nodes) {
      for (const query of ['', `?patient=${B}`, `?patientId=${B}`, `?patient=Patient/${B}&resourceType=Patient`, '?limit=1000']) {
        const res = await call(node, `${ACCESS_LOG}${query}`, tokens.patientA)
        expect(res.status, `${query} on ${node}`).toBeOneOf([200, 400, 422])
        expect(leaks(manifestB, res), `${query} on ${node}`).toEqual([])
        expect(res.text).not.toContain(B)
      }
    }
  })

  it.serial('refuses the access log to the practitioner, to a forged patient token and to nobody', async () => {
    for (const node of env().nodes) {
      expect((await call(node, ACCESS_LOG, tokens.doctor)).status).toBe(403)
      for (const token of ['', tokens.forged]) {
        const res = await call(node, ACCESS_LOG, token)
        expect(res.status, node).toBe(401)
        expect(res.text).not.toContain(B)
      }
    }
  })

  it.serial('sends no access request mail for a patient or nobody, and lists or ends no connected app for nobody or a forged token', async () => {
    const request = { patientReference: `Patient/${B}`, patientName: 'Patient B', practitionerName: 'Adversarial', resourceTypes: ['Patient'] }
    for (const node of env().nodes) {
      expect((await call(node, NOTIFY, '', { method: 'POST', body: request })).status).toBe(401)
      for (const token of [tokens.patientA, tokens.patientB]) expect((await call(node, NOTIFY, token, { method: 'POST', body: request })).status).toBe(403)
      for (const token of ['', tokens.forged]) {
        expect((await call(node, CONNECTED_APPS, token)).status).toBe(401)
        expect((await call(node, `${CONNECTED_APPS}?client_id=adversarial`, token, { method: 'DELETE' })).status).toBe(401)
      }
    }
  })
})
