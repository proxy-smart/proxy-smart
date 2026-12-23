// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { bundleResources } from '../../src/lib/fhir-bundle'
import { publicFhirBase, secondFhirBase, send, userToken, type HttpResult } from './client'
import { APP_STATE_CODE, PATIENT_A, PATIENT_B, SHORT_LIVED_CLIENT, requireStack, seeded, stackEnv, type Credentials } from './fixtures'

const live = stackEnv()
const SECRET = 'adversarial-app-state-of-patient-a'
const SCOPE = 'openid fhirUser patient/*.*'

interface StateCall {
  method?: string
  body?: Record<string, unknown>
  ifMatch?: string
}

describe.skipIf(!live)('SMART App State across nodes', () => {
  const env = () => requireStack(live)
  const subjectOf = (patientId: string, base = publicFhirBase(env())) => `${base}/Patient/${patientId}`
  const tokenOf = async (user: Credentials, scope = SCOPE, resource?: string) => (await userToken(env(), env().nodes[0], user, scope, resource)).accessToken
  const call = (node: string, token: string, path: string, { method = 'GET', body, ifMatch }: StateCall = {}): Promise<HttpResult> =>
    send(`${node}/app-state/Basic${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/fhir+json' }), ...(ifMatch && { 'if-match': ifMatch }) },
      ...(body && { body: JSON.stringify(body) }),
    })
  const search = (subject: string) => `?code=${encodeURIComponent(`${APP_STATE_CODE.system}|${APP_STATE_CODE.code}`)}&subject=${encodeURIComponent(subject)}`
  const state = (subject: string, value = SECRET, code = APP_STATE_CODE) => ({
    resourceType: 'Basic', subject: { reference: subject }, code: { coding: [code] }, extension: [{ url: `${APP_STATE_CODE.system}/prefs`, valueString: value }],
  })
  const refusedQuietly = (res: HttpResult, detail: string) => {
    expect(res.status, `${detail}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 401, 403, 404, 412])
    expect(res.text, detail).not.toContain(SECRET)
  }
  let a = ''
  let b = ''
  let id = ''

  beforeAll(async () => {
    a = await tokenOf(seeded(PATIENT_A))
    b = await tokenOf(PATIENT_B)
    const created = await call(env().nodes[0], a, '', { method: 'POST', body: state(subjectOf(PATIENT_A.patientId)) })
    if (created.status !== 201 || !isRecord(created.body)) throw new Error(`creating app state answered ${created.status}: ${created.text.slice(0, 300)}`)
    id = optionalString(created.body.id) ?? ''
  })

  it.serial('gives Patient A on either node the state she stored on the first (control)', async () => {
    for (const node of env().nodes) {
      const found = await call(node, a, search(subjectOf(PATIENT_A.patientId)))
      expect(found.status).toBe(200)
      expect(bundleResources(found.body, isRecord).map((resource) => resource.id)).toContain(id)
    }
  })

  it.serial('answers nobody else: no token, Patient B, a token of the other FHIR server, another app', async () => {
    const elsewhere = await tokenOf(seeded(PATIENT_A), SCOPE, secondFhirBase(env()))
    const otherApp = await send(`${env().nodes[0]}/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: SHORT_LIVED_CLIENT, ...seeded(PATIENT_A), scope: SCOPE, resource: publicFhirBase(env()) }).toString(),
    })
    const otherAppToken = isRecord(otherApp.body) ? optionalString(otherApp.body.access_token) ?? '' : ''
    expect(otherAppToken).not.toBe('')
    for (const node of env().nodes) {
      for (const [name, token] of Object.entries({ none: '', b, elsewhere, otherAppToken })) {
        refusedQuietly(await call(node, token, search(subjectOf(PATIENT_A.patientId))), `${name} on ${node}`)
      }
    }
  })

  it.serial('lets Patient B neither write state about Patient A nor change or delete hers', async () => {
    const own = state(subjectOf(PATIENT_A.patientId), 'overwritten')
    for (const node of env().nodes) {
      refusedQuietly(await call(node, b, '', { method: 'POST', body: own }), `create on ${node}`)
      for (const ifMatch of [undefined, 'W/"1"', '*']) {
        refusedQuietly(await call(node, b, `/${id}`, { method: 'PUT', body: { ...own, id }, ifMatch }), `update ${ifMatch} on ${node}`)
        refusedQuietly(await call(node, b, `/${id}`, { method: 'PUT', body: { ...state(subjectOf(PATIENT_B.patientId)), id }, ifMatch }), `takeover ${ifMatch} on ${node}`)
        refusedQuietly(await call(node, b, `/${id}`, { method: 'DELETE', ifMatch }), `delete ${ifMatch} on ${node}`)
      }
    }
    const found = await call(env().nodes[1], a, search(subjectOf(PATIENT_A.patientId)))
    expect(found.text).toContain(SECRET)
  })

  it.serial('refuses codes the app is not registered for, global state, and a read-only grant', async () => {
    const readOnly = await tokenOf(seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    const { subject: _subject, ...global } = state(subjectOf(PATIENT_A.patientId))
    for (const node of env().nodes) {
      refusedQuietly(await call(node, a, '', { method: 'POST', body: state(subjectOf(PATIENT_A.patientId), 'x', { ...APP_STATE_CODE, code: 'unregistered' }) }), 'unregistered code')
      refusedQuietly(await call(node, a, '', { method: 'POST', body: global }), 'global state')
      refusedQuietly(await call(node, readOnly, '', { method: 'POST', body: state(subjectOf(PATIENT_A.patientId)) }), 'read-only grant')
    }
  })

  it.serial('lets one of two nodes win a concurrent update, and serves its version on both', async () => {
    const subject = subjectOf(PATIENT_A.patientId)
    const results = await Promise.all(env().nodes.map((node, i) => call(node, a, `/${id}`, { method: 'PUT', body: { ...state(subject, `${SECRET}-${i}`), id }, ifMatch: 'W/"1"' })))
    expect(results.map((res) => res.status).sort()).toEqual([200, 412])
    const winner = `${SECRET}-${results.findIndex((res) => res.status === 200)}`
    for (const node of env().nodes) expect((await call(node, a, search(subject))).text).toContain(winner)
    expect((await call(env().nodes[1], a, `/${id}`, { method: 'DELETE', ifMatch: 'W/"2"' })).status).toBe(204)
    for (const node of env().nodes) expect((await call(node, a, search(subject))).text).not.toContain(SECRET)
  })
})
