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
import { B_ENCOUNTER, B_OBSERVATION, PATIENT_B, PATIENT_C, PRACTITIONER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const B = PATIENT_B.patientId
const C = PATIENT_C.id
const SETTLE_MS = 2 * SHARED_SYNC_INTERVAL_MS + 1_500
const CONSENT_APP_URL = 'https://consent.adversarial.example/'
const LAUNCHED = 'openid fhirUser patient/*.*'
const USER_READ = 'openid fhirUser user/*.read'
const USER_WRITE = 'openid fhirUser user/*.*'
/** The resource types the consent app grants by default when a patient approves a request. */
const APPROVED_TYPES = ['Observation', 'Condition', 'MedicationRequest']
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
    restore = await consentSettings(env(), { exemptClients: [], appClientId: CONSENT_APP.clientId, appUrl: CONSENT_APP_URL })
    patientB = await userToken(env(), env().nodes[0], PATIENT_B, LAUNCHED)
    ledgerB = new ConsentLedger(env(), () => patientB.accessToken)
    tokens.user = await consentAppToken(env(), env().nodes[0], USER_WRITE)
    tokens.launched = await consentAppToken(env(), env().nodes[0], LAUNCHED, B)
  })

  afterAll(async () => {
    try {
      await ledgerB.retireAll(env().nodes[0])
      for (const node of env().nodes) await elapsedUntil(async () => !(await listedInOtherApp(node)), SETTLE_MS)
    } finally {
      await restore()
    }
  })

  it.serial('finds Patient B, who has not consented, by search and in its picker, on every node', async () => {
    for (const node of env().nodes) {
      expect(resourcesNaming((await fhir(env(), node, tokens.user.accessToken, 'Patient?name=Berger&birthdate=1995-01-01')).body, B)).toContain(`Patient/${B}`)
      const { session } = pickerSession(await consentAppSignIn(env(), node, LAUNCHED))
      const listed = await send(`${node}/auth/patient-search?session=${session}&name=Berger&birthdate=1995-01-01`)
      expect(resourcesNaming(listed.body, B), node).toContain(`Patient/${B}`)
    }
  })

  it.serial('files an access request for Patient C, who has not consented, reads it back and withdraws it, on every node', async () => {
    for (const node of env().nodes) {
      for (const [kind, token] of Object.entries({ user: tokens.user })) {
        const request = await fhir(env(), node, token.accessToken, 'Task', { body: accessRequest(C) })
        expect(request.status, `${kind} on ${node}: ${request.text.slice(0, 200)}`).toBe(201)
        const id = idOf(request)
        const read = await fhir(env(), node, token.accessToken, `Task/${id}`)
        expect(read.status, `${kind} read on ${node}`).toBe(200)
        const mine = await fhir(env(), node, token.accessToken, `Task?requester=${DOCTOR.reference}&code=access-request&_id=${id}`)
        expect(resourcesNaming(mine.body, C), `${kind} search on ${node}`).toContain(`Task/${id}`)
        const withdrawn = await fhir(env(), node, token.accessToken, `Task/${id}`, { method: 'PUT', body: { ...accessRequest(C), id, status: 'cancelled' } })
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

  it.serial('points another app\'s picker to the consent app, and the consent app\'s own picker nowhere, on every node', async () => {
    const consentAppUrlOf = async (node: string, session: string) => {
      const { body } = await send(`${node}/auth/brand-context?session=${session}`)
      return isRecord(body) ? body.consentAppUrl : undefined
    }
    for (const node of env().nodes) {
      const other = pickerSession(await signIn(env(), node, seeded(PRACTITIONER), { scope: 'launch/patient openid fhirUser user/*.read' }))
      expect(typeof await consentAppUrlOf(node, other.session), node).toBe('string')
      const own = pickerSession(await consentAppSignIn(env(), node, LAUNCHED))
      expect(await consentAppUrlOf(node, own.session), node).toBeNull()
    }
  })

  const otherApp = (node = env().nodes[1]) => signIn(env(), node, seeded(PRACTITIONER), { scope: 'launch/patient openid fhirUser user/*.read' })
  const listedInOtherApp = async (node = env().nodes[1]) => {
    const { session } = pickerSession(await otherApp(node))
    return resourcesNaming((await send(`${node}/auth/patient-search?session=${session}&_id=${B}`)).body, B).includes(`Patient/${B}`)
  }
  const approve = (classes: string[]) => ledgerB.write(env().nodes[0], patientConsent(B, grant(DOCTOR, [permitAccess({ class: classes.map(resourceClass) })])))

  it.serial.failing('lets the practitioner launch into Patient B through another app once she approves his request as the consent app grants it', async () => {
    try {
      expect(await listedInOtherApp()).toBe(false)
      await approve(APPROVED_TYPES)
      expect(await elapsedUntil(() => listedInOtherApp(), SETTLE_MS)).toBeLessThanOrEqual(SETTLE_MS)
    } finally {
      await ledgerB.retireAll(env().nodes[0])
    }
  })

  it.serial('lets the practitioner launch into Patient B through another app once her grant covers her demographics, and read what it grants', async () => {
    const [n1, n2] = env().nodes
    expect(await elapsedUntil(async () => !(await listedInOtherApp()), SETTLE_MS)).toBeLessThanOrEqual(SETTLE_MS)
    await approve(['Patient', ...APPROVED_TYPES])
    expect(await elapsedUntil(() => listedInOtherApp(), SETTLE_MS)).toBeLessThanOrEqual(SETTLE_MS)
    const launched = tokensFrom(await launchInto(n2, await otherApp(), B))
    expect(launched.patient).toBe(B)
    const observations = await fhir(env(), n1, launched.accessToken, `Observation?patient=${B}`)
    expect(observations.status).toBe(200)
    expect(resourcesNaming(observations.body, B).length).toBeGreaterThan(0)
  })
})
