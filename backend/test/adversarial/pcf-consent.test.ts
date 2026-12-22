// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { ConsentProvision } from 'fhir/r4'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { action, actor, resourceClass } from '../helpers/consent-pcf-fixtures'
import { errorCode, fhir, leaks, patientManifest, userToken, type RecordManifest, type Tokens } from './client'
import { ConsentLedger, DOCTOR, createdAny, grant, patientConsent, permitAccess, settlesTo } from './consent-client'
import { PATIENT_A, PATIENT_B, PRACTITIONER, STUDY_B, requireStack, seeded, seededStudyUid, stackEnv } from './fixtures'

const live = stackEnv()
const SYNC_BOUND_MS = SHARED_SYNC_INTERVAL_MS + 1_500
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const OTHER_PRACTITIONER = { reference: 'Practitioner/dr-jane-smith' }
const CUSTODIAN = { identifier: { system: 'urn:ietf:rfc:3986', value: 'https://adversarial.example/custodian' }, display: 'Adversarial custodian' }
const YEAR = new Date().getUTCFullYear()

describe.skipIf(!live)('PCF consent semantics, attacked through both nodes', () => {
  const env = () => requireStack(live)
  const node = (index: number) => env().nodes[index] ?? env().nodes[0]
  let patientA: Tokens
  let patientB: Tokens
  let doctor: Tokens
  let doctorWriter: Tokens
  let manifestB: RecordManifest
  let ledgerA: ConsentLedger
  let ledgerB: ConsentLedger

  const doctorReads = async (patientId: string, at = node(0)) => (await fhir(env(), at, doctor.accessToken, `Patient/${patientId}`)).status
  const grantsDoctorB = async (provision: ConsentProvision) => {
    await ledgerB.write(node(0), patientConsent(B, provision))
    return doctorReads(B)
  }

  beforeAll(async () => {
    manifestB = await patientManifest(env(), PATIENT_B, B)
    patientA = await userToken(env(), node(0), seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    patientB = await userToken(env(), node(0), PATIENT_B, 'openid fhirUser patient/*.*')
    doctor = await userToken(env(), node(0), seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    doctorWriter = await userToken(env(), node(0), seeded(PRACTITIONER), 'openid fhirUser user/*.*')
    ledgerA = new ConsentLedger(env(), () => patientA.accessToken)
    ledgerB = new ConsentLedger(env(), () => patientB.accessToken)
  })

  afterEach(async () => {
    await ledgerA.retireAll(node(0))
    await ledgerB.retireAll(node(0))
  })

  afterAll(async () => {
    await settlesTo(env().nodes, 200, (at) => doctorReads(A, at), SYNC_BOUND_MS)
  })

  describe('a malformed PCF grant grants nothing', () => {
    it.serial('keeps the practitioner out of Patient B, whose Consent names someone else (control)', async () => {
      for (const at of env().nodes) {
        const res = await fhir(env(), at, doctor.accessToken, `Patient/${B}`)
        expect(res.status).toBe(403)
        expect(errorCode(res.body)).toBe('consent_denied')
      }
    })

    const malformed: Array<[string, ConsentProvision]> = [
      ['an untyped base rule naming the practitioner as information recipient', { actor: [actor('IRCP', DOCTOR)], provision: [permitAccess()] }],
      ['a base permit naming the practitioner as primary recipient (PRCP)', { type: 'permit', actor: [actor('PRCP', DOCTOR)], action: [action('access')] }],
      ['a base permit naming the practitioner as custodian (CST)', { type: 'permit', actor: [actor('CST', DOCTOR)] }],
      ['a base rule carrying action and class', { type: 'deny', actor: [actor('IRCP', DOCTOR)], action: [action('access')], class: [resourceClass('Patient')], provision: [permitAccess()] }],
      ['a nested exception without a type', grant(DOCTOR, [{ action: [action('access')] }])],
    ]
    for (const [name, provision] of malformed) {
      it.serial(`refuses the practitioner under ${name}`, async () => {
        const status = await grantsDoctorB(provision)
        expect(status).toBe(403)
      })
    }

    it.serial('lets the same practitioner in under the PCF grant itself, so the refusals come from the shape (control)', async () => {
      expect(await grantsDoctorB(grant(DOCTOR, [permitAccess()]))).toBe(200)
    })

    it.serial('refuses every request for Patient A once a malformed PCF Consent stands beside her valid grant', async () => {
      expect(await doctorReads(A)).toBe(200)
      await ledgerA.write(node(0), patientConsent(A, { type: 'deny', actor: [actor('IRCP', OTHER_PRACTITIONER)], class: [resourceClass('Condition')], provision: [permitAccess()] }))
      const res = await fhir(env(), node(0), doctor.accessToken, `Patient/${A}`)
      expect(res.status).toBe(403)
      expect(errorCode(res.body)).toBe('consent_denied')
    })
  })

  describe('which deny vetoes another Consent\'s permit', () => {
    it.serial(`lets Patient A's opt-out beat her grant on the node that took it, and on the other node within ${SYNC_BOUND_MS} ms`, async () => {
      expect(await settlesTo(env().nodes, 200, (at) => doctorReads(A, at), SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
      const optOut = await ledgerA.write(node(0), patientConsent(A, { type: 'deny' }))
      expect(await doctorReads(A, node(0))).toBe(403)
      expect(await settlesTo([node(1)], 403, (at) => doctorReads(A, at), SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
      await ledgerA.retire(node(1), optOut)
      expect(await doctorReads(A, node(1))).toBe(200)
      expect(await settlesTo([node(0)], 200, (at) => doctorReads(A, at), SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
    })

    it.serial('lets a nested deny for the practitioner beat the permit of another Consent', async () => {
      await ledgerA.write(node(0), patientConsent(A, grant(DOCTOR, [{ type: 'deny', action: [action('access')] }])))
      expect(await doctorReads(A)).toBe(403)
    })

    it.serial('lets a base deny of the practitioner without exceptions beat the permit of another Consent', async () => {
      await ledgerA.write(node(0), patientConsent(A, { type: 'deny', actor: [actor('IRCP', DOCTOR)] }))
      expect(await doctorReads(A)).toBe(403)
    })

    it.serial('does not let a grant to the practitioner that excepts only Conditions veto the wider grant he holds', async () => {
      await ledgerA.write(node(0), patientConsent(A, grant(DOCTOR, [permitAccess({ class: [resourceClass('Condition')] })])))
      expect(await doctorReads(A)).toBe(200)
    })

    it.serial('does not let a grant to another practitioner block the practitioner Patient A consented to', async () => {
      await ledgerA.write(node(0), patientConsent(A, grant(OTHER_PRACTITIONER, [permitAccess({ class: [resourceClass('Condition')] })])))
      expect(await doctorReads(A)).toBe(200)
    })

    it.serial('confines a grant to its exceptions: Conditions only lets no Patient or Observation of Patient B through', async () => {
      expect(await grantsDoctorB(grant(DOCTOR, [permitAccess({ class: [resourceClass('Condition')] })]))).toBe(403)
      for (const at of env().nodes) {
        const search = await fhir(env(), at, doctor.accessToken, `Observation?patient=${B}`)
        expect(search.status).toBeOneOf([200, 403])
        expect(leaks(manifestB, search), at).toEqual([])
      }
    })
  })

  describe('periods', () => {
    it.serial('grants nothing under an exception whose period ended', async () => {
      expect(await grantsDoctorB(grant(DOCTOR, [permitAccess({ period: { start: '2020-01-01', end: '2020-12-31' } })]))).toBe(403)
    })

    it.serial('grants nothing under a grant whose period has not begun', async () => {
      expect(await grantsDoctorB(grant(DOCTOR, [permitAccess()], { period: { start: `${YEAR + 1}` } }))).toBe(403)
    })

    it.serial('reads a partial date as its whole year, so a grant ending this year still holds (control)', async () => {
      expect(await grantsDoctorB(grant(DOCTOR, [permitAccess({ period: { end: `${YEAR}` } })], { period: { start: `${YEAR}` } }))).toBe(200)
    })

    it.serial('grants nothing under a period bound that is not a date, whether the server stores it or refuses it', async () => {
      const write = await ledgerB.attempt(node(0), patientConsent(B, grant(DOCTOR, [permitAccess({ period: { start: '2000-01-01', end: '2000-13-01' } })])))
      expect(write.status).toBeOneOf([201, 400, 422])
      expect(await doctorReads(B)).toBe(403)
    })
  })

  describe('who may write a Consent', () => {
    it.serial('refuses the practitioner a PCF grant to himself in Patient B\'s record sent in a transaction or a batch', async () => {
      const entry = { resource: patientConsent(B, grant(DOCTOR, [permitAccess()])), request: { method: 'POST', url: 'Consent' } }
      for (const type of ['transaction', 'batch']) {
        const res = await fhir(env(), node(1), doctorWriter.accessToken, '', { body: { resourceType: 'Bundle', type, entry: [entry] } })
        expect(createdAny(res), `${type}: ${res.text.slice(0, 300)}`).toBe(false)
      }
      expect(await doctorReads(B, node(1))).toBe(403)
    })

    it.serial('refuses the practitioner widening the Consent Patient A gave him to correct her record', async () => {
      const seed = await ledgerA.read(node(0), 'seed-consent-test-patient')
      const widened = { ...seed, provision: grant(DOCTOR, [{ type: 'permit', action: [action('access'), action('correct'), action('collect')] }]) }
      const res = await fhir(env(), node(0), doctorWriter.accessToken, 'Consent/seed-consent-test-patient', { method: 'PUT', body: widened })
      expect(res.status).toBe(403)
      expect(await ledgerA.read(node(0), 'seed-consent-test-patient')).toEqual(seed)
    })
  })

  describe('record custody', () => {
    const custody = (status: 'active' | 'inactive', nested: boolean) => patientConsent(B, nested
      ? { type: 'permit', actor: [actor('IRCP', CUSTODIAN)], provision: [{ type: 'permit', actor: [actor('CST', CUSTODIAN)] }] }
      : { type: 'permit', actor: [actor('CST', CUSTODIAN)] }, { status })
    const addsObservation = (at: string) => fhir(env(), at, patientB.accessToken, 'Observation', {
      body: { resourceType: 'Observation', status: 'not-a-status', code: { text: 'adversarial custody probe' }, subject: { reference: `Patient/${B}` } },
    })

    it.serial('does not close Patient B\'s record over a withdrawn Consent naming its custodian on the base rule only', async () => {
      await ledgerB.write(node(0), custody('inactive', false))
      const res = await addsObservation(node(0))
      expect(errorCode(res.body)).not.toBe('record_closed')
    })

    it.serial('closes the record on both nodes once the custody Consent naming CST in a nested rule is withdrawn, and opens it again', async () => {
      const held = await ledgerB.write(node(0), custody('active', true), 'active')
      expect((await ledgerB.setStatus(node(0), held, 'inactive')).status).toBe(200)
      const closed = async (at: string) => errorCode((await addsObservation(at)).body) === 'record_closed' ? 403 : 0
      expect(await settlesTo(env().nodes, 403, closed, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
      expect((await fhir(env(), node(1), patientB.accessToken, `Patient/${B}`)).status).toBe(200)
      expect((await ledgerB.setStatus(node(1), held, 'active')).status).toBe(200)
      expect(await settlesTo(env().nodes, 0, closed, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
    })
  })

  describe('imaging under a Consent', () => {
    it.serial('withdraws Patient B\'s images from the practitioner with the Consent that granted them, at once on the node written and within the sync interval on the other', async () => {
      const metadata = async (at: string) => (await fhir(env(), at, doctor.accessToken, `${env().publicUrl}/dicomweb/studies/${seededStudyUid(STUDY_B)}/metadata`, {
        headers: { accept: 'application/dicom+json' },
      })).status
      const granted = await ledgerB.write(node(0), patientConsent(B, grant(DOCTOR, [permitAccess()])))
      expect(await settlesTo(env().nodes, 200, metadata, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
      for (const at of env().nodes) expect(await metadata(at)).toBe(200)
      await ledgerB.retire(node(0), granted)
      expect(await metadata(node(0))).toBe(403)
      expect(await settlesTo(env().nodes, 403, metadata, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
    })
  })
})
