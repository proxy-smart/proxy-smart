// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { resourceClass } from '../helpers/consent-pcf-fixtures'
import { elapsedUntil, fhir, resourcesNaming, send, tokensFrom, userToken, type HttpResult, type Tokens } from './client'
import { launchInto, pickerSession, signIn } from './browser'
import { ConsentLedger, DOCTOR, grant, patientConsent, permitAccess } from './consent-client'
import { CONSENT_APP, accessRequest, consentAppSignIn, consentAppToken, consentSettings } from './consent-app-client'
import { B_ENCOUNTER, B_OBSERVATION, PATIENT_B, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const B = PATIENT_B.patientId
const SETTLE_MS = 2 * SHARED_SYNC_INTERVAL_MS + 1_500
const LAUNCHED = 'openid fhirUser patient/*.*'
const USER_READ = 'openid fhirUser user/*.read'
const USER_WRITE = 'openid fhirUser user/*.*'
const CHART_READS = [
  `Observation?patient=${B}`, `Condition?patient=${B}`, `DocumentReference?patient=${B}`, `Encounter?patient=${B}`,
  B_OBSERVATION, B_ENCOUNTER, `Patient/${B}/$everything`, `Patient?_id=${B}&_revinclude=Observation:subject`, `Patient/${B}/Observation`,
]

/** Records of Patient B's chart in an answer, leaving out her demographics and the access requests the consent app may handle. */
const chartRecords = (res: HttpResult): string[] => resourcesNaming(res.body, B).filter((ref) => !ref.startsWith('Patient/') && !ref.startsWith('Task/'))
const idOf = (res: HttpResult): string => (isRecord(res.body) ? optionalString(res.body.id) : undefined) ?? ''

describe.skipIf(!live)('the consent app while the deployment exempts it from consent', () => {
  const env = () => requireStack(live)
  const tokens: Record<string, Tokens> = {}
  let restore = async () => {}

  beforeAll(async () => {
    restore = await consentSettings(env(), { exemptClients: [CONSENT_APP.clientId], appClientId: CONSENT_APP.clientId })
    tokens.user = await consentAppToken(env(), env().nodes[0], USER_READ)
    tokens.launched = await consentAppToken(env(), env().nodes[0], LAUNCHED, B)
  })

  afterAll(async () => {
    await restore()
  })

  it.serial('gives the practitioner nothing of Patient B\'s chart through the consent app, with a user token or one launched into her, on every node', async () => {
    for (const node of env().nodes) {
      for (const [kind, token] of Object.entries(tokens)) {
        for (const path of CHART_READS) {
          const res = await fhir(env(), node, token.accessToken, path)
          expect(chartRecords(res), `${kind} ${path} on ${node}`).toEqual([])
        }
      }
    }
  })
})

describe.skipIf(!live)('the consent app with no exemption', () => {
  const env = () => requireStack(live)
  const tokens: Record<string, Tokens> = {}
  let restore = async () => {}
  let ledgerB: ConsentLedger
  let patientB: Tokens

  beforeAll(async () => {
    restore = await consentSettings(env(), { exemptClients: [], appClientId: CONSENT_APP.clientId })
    patientB = await userToken(env(), env().nodes[0], PATIENT_B, LAUNCHED)
    ledgerB = new ConsentLedger(env(), () => patientB.accessToken)
    tokens.user = await consentAppToken(env(), env().nodes[0], USER_WRITE)
    tokens.launched = await consentAppToken(env(), env().nodes[0], LAUNCHED, B)
  })

  afterAll(async () => {
    await ledgerB.retireAll(env().nodes[0])
    await restore()
  })

  it.serial('finds Patient B, who has not consented, by search and in its picker, on every node', async () => {
    for (const node of env().nodes) {
      expect(resourcesNaming((await fhir(env(), node, tokens.user.accessToken, 'Patient?name=Berger')).body, B)).toContain(`Patient/${B}`)
      const { session } = pickerSession(await consentAppSignIn(env(), node, LAUNCHED))
      const listed = await send(`${node}/auth/patient-search?session=${session}&name=Berger`)
      expect(resourcesNaming(listed.body, B), node).toContain(`Patient/${B}`)
    }
  })

  it.serial('files an access request for Patient B, reads it back and withdraws it, with both tokens on every node', async () => {
    for (const node of env().nodes) {
      for (const [kind, token] of Object.entries(tokens)) {
        const filed = await fhir(env(), node, token.accessToken, 'Task', { body: accessRequest(B) })
        expect(filed.status, `${kind} on ${node}: ${filed.text.slice(0, 200)}`).toBe(201)
        const id = idOf(filed)
        const read = await fhir(env(), node, token.accessToken, `Task/${id}`)
        expect(read.status, `${kind} read on ${node}`).toBe(200)
        const mine = await fhir(env(), node, token.accessToken, `Task?requester=${DOCTOR.reference}&code=access-request&_count=200`)
        expect(resourcesNaming(mine.body, B), `${kind} search on ${node}`).toContain(`Task/${id}`)
        const withdrawn = await fhir(env(), node, token.accessToken, `Task/${id}`, { method: 'PUT', body: { ...accessRequest(B), id, status: 'cancelled' } })
        expect(withdrawn.status, `${kind} withdraw on ${node}: ${withdrawn.text.slice(0, 200)}`).toBe(200)
      }
    }
  })

  it.serial('refuses every other record of Patient B\'s chart, with both tokens on every node', async () => {
    for (const node of env().nodes) {
      for (const [kind, token] of Object.entries(tokens)) {
        for (const path of CHART_READS) {
          const res = await fhir(env(), node, token.accessToken, path)
          expect(chartRecords(res), `${kind} ${path} on ${node}`).toEqual([])
        }
        const probe = await fhir(env(), node, token.accessToken, `Patient?_has:Observation:subject:_id=${B_OBSERVATION.split('/')[1]}`)
        expect(resourcesNaming(probe.body, B), `${kind} _has on ${node}`).toEqual([])
      }
    }
  })

  it.serial('files no Task but an access request in the practitioner\'s own name, and turns no Task of Patient B into one', async () => {
    const own = await fhir(env(), env().nodes[0], patientB.accessToken, 'Task', { body: { resourceType: 'Task', status: 'requested', intent: 'order', for: { reference: `Patient/${B}` }, description: 'adversarial' } })
    expect(own.status).toBe(201)
    const clinical = idOf(own)
    for (const node of env().nodes) {
      for (const [kind, token] of Object.entries(tokens)) {
        const attempts: Array<[string, string, Record<string, unknown>, string]> = [
          ['POST', 'Task', accessRequest(B, { requester: { reference: 'Practitioner/dr-jane-smith' } }), 'another requester'],
          ['POST', 'Task', accessRequest(B, { code: { coding: [{ system: 'http://proxy-smart.dev/task-type', code: 'order' }] } }), 'another code'],
          ['POST', 'Task', accessRequest(B, { status: 'accepted' }), 'already accepted'],
          ['PUT', `Task/${clinical}`, { ...accessRequest(B), id: clinical, status: 'cancelled' }, 'over a Task of Patient B'],
        ]
        for (const [method, path, body, detail] of attempts) {
          const res = await fhir(env(), node, token.accessToken, path, { method, body })
          expect(res.status, `${kind} ${detail} on ${node}: ${res.text.slice(0, 160)}`).toBeOneOf([400, 401, 403, 404, 409, 412, 422])
        }
        expect(resourcesNaming((await fhir(env(), node, token.accessToken, `Task/${clinical}`)).body, B), `${kind} reads Patient B's Task on ${node}`).toEqual([])
      }
    }
  })

  it.serial('lets the practitioner launch into Patient B through another app once she approves his request', async () => {
    const [n1, n2] = env().nodes
    const otherApp = () => signIn(env(), n2, seeded(PRACTITIONER), { scope: 'launch/patient openid fhirUser user/*.read' })
    const listedInOtherApp = async () => {
      const { session } = pickerSession(await otherApp())
      return resourcesNaming((await send(`${n2}/auth/patient-search?session=${session}&_id=${B}`)).body, B).includes(`Patient/${B}`)
    }
    expect(await listedInOtherApp()).toBe(false)
    await ledgerB.write(n1, patientConsent(B, grant(DOCTOR, [permitAccess({ class: [resourceClass('Observation'), resourceClass('Condition'), resourceClass('MedicationRequest')] })])))
    expect(await elapsedUntil(listedInOtherApp, SETTLE_MS)).toBeLessThanOrEqual(SETTLE_MS)
    const launched = tokensFrom(await launchInto(n2, await otherApp(), B))
    expect(launched.patient).toBe(B)
    const observations = await fhir(env(), n1, launched.accessToken, `Observation?patient=${B}`)
    expect(observations.status).toBe(200)
    expect(resourcesNaming(observations.body, B).length).toBeGreaterThan(0)
  })
})
