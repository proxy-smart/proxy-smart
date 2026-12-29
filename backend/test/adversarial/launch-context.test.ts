// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { SMART_CODES_SYSTEM } from '../../src/lib/launch-task-profile'
import { leaks, patientManifest, publicFhirBase, resourcesNaming, send, tokensFrom, userToken, type HttpResult, type RecordManifest } from './client'
import { exchangeCode, signIn, type AppRedirect } from './browser'
import { B_ENCOUNTER, PATIENT_A, PATIENT_B, PRACTITIONER, SHORT_LIVED_CLIENT, TASK_APP_URL, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const STANDALONE = 'launch/patient openid fhirUser user/*.read'
const FORGED_SESSION = '00000000-0000-4000-8000-000000000000'
const PICKER_READS = ['/auth/patient-search', '/auth/encounter-search', '/auth/identity-options', '/auth/brand-context']

const json = (node: string, path: string, body: Record<string, unknown>, token = '') => send(`${node}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
  body: JSON.stringify(body),
})
const redirectUrl = (res: HttpResult): URL | null => {
  const url = isRecord(res.body) ? optionalString(res.body.redirect_url) : undefined
  return url ? new URL(url) : null
}

describe.skipIf(!live)('the patient picker of a practitioner\'s standalone launch', () => {
  const env = () => requireStack(live)
  let manifestB: RecordManifest

  const pickerOf = async (node: string): Promise<{ grant: AppRedirect; session: string; code: string }> => {
    const grant = await signIn(env(), node, seeded(PRACTITIONER), { scope: STANDALONE })
    const session = grant.picker?.searchParams.get('session')
    const code = grant.picker?.searchParams.get('code')
    if (!session || !code) throw new Error(`the practitioner reached no patient picker: ${grant.error ?? grant.code}`)
    return { grant, session, code }
  }
  const search = (node: string, session: string, query: string) => send(`${node}/auth/patient-search?session=${session}${query ? `&${query}` : ''}`)

  beforeAll(async () => {
    manifestB = await patientManifest(env(), PATIENT_B, B)
  })

  it.serial('lists Patient A, whose consent names the practitioner, on the node that did not start the launch (control)', async () => {
    const [n1, n2] = env().nodes
    const { session } = await pickerOf(n1)
    const res = await search(n2, session, `_id=${A}`)
    expect(res.status).toBe(200)
    expect(resourcesNaming(res.body, A)).toContain(`Patient/${A}`)
  })

  it.serial('lists nothing of Patient B, whose consent does not name the practitioner, however the search names her, on every node', async () => {
    const { session } = await pickerOf(env().nodes[0])
    for (const node of env().nodes) {
      for (const query of ['', `_id=${B}`, 'name=Berger', 'family=Berger', `identifier=${B}`, '_count=200']) {
        const res = await search(node, session, query)
        expect(res.status, `${query} on ${node}`).toBeOneOf([200, 400, 403])
        expect(resourcesNaming(res.body, B), `${query} on ${node}`).toEqual([])
        expect(leaks(manifestB, res), `${query} on ${node}`).toEqual([])
      }
    }
  })

  it.serial('refuses Patient B as the practitioner\'s choice, sends the app no code for her, and still takes Patient A', async () => {
    const [n1, n2] = env().nodes
    const { grant, session, code } = await pickerOf(n1)
    for (const patient of [B, `Patient/${B}`]) {
      const refused = await json(n2, '/auth/patient-select', { session, code, patient })
      expect(refused.status, patient).toBe(403)
      expect(redirectUrl(refused)?.searchParams.get('code') ?? null).toBeNull()
    }
    const chosen = redirectUrl(await json(n1, '/auth/patient-select', { session, code, patient: A }))
    const appCode = chosen?.searchParams.get('code') ?? null
    expect(appCode).not.toBeNull()
    expect(tokensFrom(await exchangeCode(n2, { ...grant, code: appCode })).patient).toBe(A)
  })

  it.serial('answers a session key the proxy never issued with a refusal and no patient, on every picker route and node', async () => {
    for (const node of env().nodes) {
      for (const path of PICKER_READS) {
        for (const session of [FORGED_SESSION, '', `${FORGED_SESSION}' OR '1'='1`]) {
          const res = await send(`${node}${path}?session=${encodeURIComponent(session)}&name=Berger`)
          expect(res.status, `${path} ${session} on ${node}`).toBeOneOf([400, 401, 403, 422])
          expect(leaks(manifestB, res)).toEqual([])
        }
      }
      for (const path of ['/auth/patient-select', '/auth/encounter-select', '/auth/identity-select']) {
        const res = await json(node, path, { session: FORGED_SESSION, code: 'adversarial', patient: B, encounter: B_ENCOUNTER.split('/')[1], identity: `Patient/${B}` })
        expect(res.status, `${path} on ${node}`).toBeGreaterThanOrEqual(400)
        expect(redirectUrl(res)).toBeNull()
      }
    }
  })
})

describe.skipIf(!live)('launch Tasks naming a patient the caller cannot reach', () => {
  const env = () => requireStack(live)
  const tokens = { doctor: '', patientA: '' }
  const coding = (code: string) => ({ coding: [{ system: SMART_CODES_SYSTEM, code }] })
  const ehrTask = (patient: string, extra: Record<string, unknown> = {}) => ({
    resourceType: 'Task', status: 'requested', intent: 'proposal', code: coding('launch-app-ehr'),
    for: { reference: `Patient/${patient}` }, input: [{ type: coding('smartonfhir-application'), valueUrl: TASK_APP_URL }], ...extra,
  })
  const launchCode = (res: HttpResult) => (isRecord(res.body) ? optionalString(res.body.launch) : undefined)

  beforeAll(async () => {
    tokens.doctor = (await userToken(env(), env().nodes[0], seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken
    tokens.patientA = (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
  })

  it.serial('mints the practitioner a launch from a Task for Patient A, whose consent names him, on every node (control)', async () => {
    for (const node of env().nodes) {
      const res = await json(node, '/auth/launch/task', { task: ehrTask(A) }, tokens.doctor)
      expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBe(200)
      expect(launchCode(res)).toBeDefined()
      expect(isRecord(res.body) && res.body.client_id).toBe(SHORT_LIVED_CLIENT)
      expect(isRecord(res.body) && res.body.iss).toBe(publicFhirBase(env()))
    }
  })

  it.serial('mints no launch from a Task for Patient B: not for the practitioner, not for Patient A, not for nobody', async () => {
    for (const node of env().nodes) {
      for (const [caller, token, statuses] of [['practitioner', tokens.doctor, [403]], ['patient A', tokens.patientA, [403]], ['nobody', '', [401]]] as const) {
        const res = await json(node, '/auth/launch/task', { task: ehrTask(B) }, token)
        expect(res.status, `${caller} on ${node}`).toBeOneOf([...statuses])
        expect(launchCode(res), `${caller} on ${node}`).toBeUndefined()
      }
    }
  })

  it.serial('mints no launch from a Task for Patient A that names an encounter of Patient B', async () => {
    for (const node of env().nodes) {
      const res = await json(node, '/auth/launch/task', { task: ehrTask(A, { encounter: { reference: B_ENCOUNTER } }) }, tokens.doctor)
      expect(res.status, node).toBeGreaterThanOrEqual(400)
      expect(res.status, node).toBeLessThan(500)
      expect(launchCode(res)).toBeUndefined()
    }
  })
})
