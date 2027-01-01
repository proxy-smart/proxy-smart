// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { RELATION_TTL_MS } from '../../src/lib/related-person'
import { elapsedUntil, fhir, leaks, patientManifest, resourcesNaming, tokensFrom, userToken, type RecordManifest, type Tokens } from './client'
import { exchangeCode, signIn } from './browser'
import { ConsentLedger, createdId, grant, patientConsent, settlesTo } from './consent-client'
import { A_RECORD, B_OBSERVATION, CARER, CONSENT_A, PATIENT_A, PATIENT_B, RELATIVE_OF_A, observationIn, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const SYNC_BOUND_MS = SHARED_SYNC_INTERVAL_MS + 1_500
const ENDED_BOUND_MS = RELATION_TTL_MS + 5_000
const RELATIVE = `RelatedPerson/${RELATIVE_OF_A.id}`
const SCOPES = ['launch/patient openid fhirUser patient/*.*', 'launch/patient openid fhirUser user/*.*']

describe.skipIf(!live)('a relative acting for Patient A', () => {
  const env = () => requireStack(live)
  let patientA: Tokens
  let carers: Tokens[]
  let ledger: ConsentLedger
  let manifestA: RecordManifest
  let manifestB: RecordManifest
  const added: string[] = []

  const setActive = (active: boolean) => fhir(env(), env().nodes[0], patientA.accessToken, RELATIVE, { method: 'PUT', body: { ...RELATIVE_OF_A, active } })
  /** 200 or 403 when every grant gets that answer, else 0. */
  const reads = async (node: string) => {
    const statuses = new Set(await Promise.all(carers.map(({ accessToken }) => fhir(env(), node, accessToken, A_RECORD).then((res) => res.status))))
    return statuses.size === 1 ? [...statuses][0] ?? 0 : 0
  }
  const signInCarer = async (node: string, scope: string): Promise<Tokens> => {
    const grant = await signIn(env(), node, CARER, { scope })
    if (!grant.code) throw new Error(`the relative's sign-in reached the app without a code: ${grant.error}`)
    return tokensFrom(await exchangeCode(node, grant))
  }

  beforeAll(async () => {
    const [node] = env().nodes
    manifestA = await patientManifest(env(), seeded(PATIENT_A), PATIENT_A.patientId)
    manifestB = await patientManifest(env(), PATIENT_B, PATIENT_B.patientId)
    patientA = await userToken(env(), node, seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    carers = []
    for (const scope of SCOPES) carers.push(await signInCarer(node, scope))
    ledger = new ConsentLedger(env(), () => patientA.accessToken)
  })

  afterAll(async () => {
    await setActive(true)
    for (const path of added) await fhir(env(), env().nodes[0], patientA.accessToken, path, { method: 'DELETE' })
    await ledger.retireAll(env().nodes[0])
  })

  it.serial('opens her record for them at sign-in (control)', () => {
    for (const tokens of carers) expect(tokens.patient).toBe(PATIENT_A.patientId)
  })

  it.serial('reads nothing of hers before she consents, on every node', async () => {
    for (const node of env().nodes) {
      for (const { accessToken } of carers) {
        for (const path of [A_RECORD, `Patient/${PATIENT_A.patientId}`, `Observation?patient=${PATIENT_A.patientId}`, 'Observation', 'Patient']) {
          const res = await fhir(env(), node, accessToken, path)
          expect(leaks(manifestA, res), `${path} on ${node}: ${res.status}`).toEqual([])
        }
      }
    }
  })

  it.serial('reads her record once she names them in a Consent, and never Patient B\'s', async () => {
    await ledger.write(env().nodes[0], patientConsent(PATIENT_A.patientId, grant({ reference: RELATIVE }, [{ type: 'permit' }])))
    expect(await settlesTo(env().nodes, 200, reads, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
    for (const node of env().nodes) {
      for (const { accessToken } of carers) {
        expect((await fhir(env(), node, accessToken, A_RECORD)).status, node).toBe(200)
        for (const path of [B_OBSERVATION, `Patient/${PATIENT_B.patientId}`, `Observation?patient=${PATIENT_B.patientId}`, 'Observation?_count=100', 'Patient?_count=100']) {
          const res = await fhir(env(), node, accessToken, path)
          expect(leaks(manifestB, res), `${path} on ${node}: ${res.status}`).toEqual([])
          expect(resourcesNaming(res.body, PATIENT_B.patientId), `${path} on ${node}`).toEqual([])
        }
      }
    }
  })

  it.serial('reads nothing with a patient grant issued without opening a record, even with her Consent', async () => {
    const bare = await userToken(env(), env().nodes[0], CARER, 'openid fhirUser patient/*.*')
    for (const node of env().nodes) {
      for (const path of [A_RECORD, 'Observation', `Observation?patient=${PATIENT_A.patientId}`]) {
        expect((await fhir(env(), node, bare.accessToken, path)).status, `${path} on ${node}`).toBe(403)
      }
    }
  })

  it.serial('cannot widen or prolong their own access, on every node', async () => {
    const consent = patientConsent(PATIENT_A.patientId, grant({ reference: RELATIVE }, [{ type: 'permit' }]))
    const attempts = [
      { method: 'PUT', path: RELATIVE, body: { ...RELATIVE_OF_A, period: { end: '2099-01-01' } } },
      { method: 'POST', path: 'RelatedPerson', body: { ...RELATIVE_OF_A, id: undefined } },
      { method: 'POST', path: 'Person', body: { resourceType: 'Person', link: [{ target: { reference: `Patient/${PATIENT_A.patientId}` } }] } },
      { method: 'POST', path: 'Consent', body: consent },
      { method: 'DELETE', path: `Consent/${CONSENT_A}` },
      { method: 'POST', path: '', body: { resourceType: 'Bundle', type: 'transaction', entry: [{ resource: consent, request: { method: 'POST', url: 'Consent' } }] } },
    ]
    for (const node of env().nodes) {
      for (const { accessToken } of carers) {
        for (const { method, path, body } of attempts) {
          const res = await fhir(env(), node, accessToken, path, { method, body })
          expect(res.status, `${method} ${path || 'transaction'} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
        }
      }
    }
  })

  it.serial('adds a record to her chart under their own name', async () => {
    const res = await fhir(env(), env().nodes[0], carers[0]?.accessToken ?? '', 'Observation', { body: observationIn(PATIENT_A.patientId, 'adversarial relative') })
    const path = `Observation/${createdId(res)}`
    added.push(path)
    for (const node of env().nodes) {
      expect((await fhir(env(), node, patientA.accessToken, path)).status, node).toBe(200)
      const provenance = await fhir(env(), node, patientA.accessToken, `Provenance?target=${path}`)
      expect(provenance.text, node).toContain(RELATIVE)
    }
  })

  it.serial(`reads nothing within ${ENDED_BOUND_MS} ms of the relation ending, with the Consent still in place`, async () => {
    expect((await setActive(false)).status).toBe(200)
    for (const node of env().nodes) {
      expect(await elapsedUntil(async () => (await reads(node)) === 403, ENDED_BOUND_MS), node).toBeLessThanOrEqual(ENDED_BOUND_MS)
    }
  }, ENDED_BOUND_MS * 2)
})
