// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { REVOCATION_TTL_MS } from '../../src/lib/consent/shl-consent'
import { SHL_CONSENT_CATEGORY, SHL_CONSENT_IDENTIFIER_SYSTEM } from '../../src/lib/consent/share-consent-terms'
import { MAX_PASSCODE_ATTEMPTS } from '../../src/lib/shl/passcode'
import { action, actor } from '../helpers/consent-pcf-fixtures'
import { backendToken, clientAssertion, elapsedUntil, fhir, leaks, patientManifest, rawHttp, tokensFrom, userToken, type HttpResult, type RecordManifest, type Tokens } from './client'
import { ConsentLedger, DOCTOR, grant, patientConsent, permitAccess } from './consent-client'
import { B_OBSERVATION, NARROW_SCOPES, PATIENT_A, PATIENT_B, PRACTITIONER, STUDY_B, observationIn, requireStack, seeded, seededStudyUid, stackEnv } from './fixtures'
import { STOW_CONTENT_TYPE, dicomInstance, stowBody } from '../helpers/dicom-instance'
import { accessDocument, attest, mintShare, mintedShare, openShare, sessionToken, shareConsentQuery, shareFhir, shareLinkOf, type ShareLink } from './shl-client'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const REVOCATION_BOUND_MS = REVOCATION_TTL_MS + SHARED_SYNC_INTERVAL_MS
const PASSCODE = 'Adversarial-share-passcode'
const MARKER = 'adversarial-shl-write-probe'
const SHARE_CATEGORY = { coding: [{ system: SHL_CONSENT_CATEGORY.system, code: SHL_CONSENT_CATEGORY.code }] }

const refusedStatus = (res: HttpResult) => res.status >= 400 && res.status < 500
const writeRefused = (res: HttpResult) => refusedStatus(res) && res.status !== 401

describe.skipIf(!live)('SMART Health Link shares, attacked through both nodes', () => {
  const env = () => requireStack(live)
  const node = (index: number) => env().nodes[index] ?? env().nodes[0]
  let patientA: Tokens
  let patientB: Tokens
  let doctor: Tokens
  let doctorWriter: Tokens
  let manifestB: RecordManifest
  let ledgerA: ConsentLedger
  let ledgerB: ConsentLedger
  let share: ShareLink
  let shareToken: string
  let expiring: ShareLink
  let expiringToken: string

  const shareConsentOf = async (link: ShareLink): Promise<Record<string, unknown>> => {
    const res = await fhir(env(), node(0), patientA.accessToken, shareConsentQuery(link))
    const entry = isRecord(res.body) && Array.isArray(res.body.entry) ? res.body.entry.find(isRecord) : undefined
    if (!isRecord(entry) || !isRecord(entry.resource)) throw new Error(`the Consent of share ${link.id} is not found: ${res.status}`)
    return entry.resource
  }
  const putShareConsent = async (link: ShareLink, change: (consent: Record<string, unknown>) => Record<string, unknown>) => {
    const consent = await shareConsentOf(link)
    return fhir(env(), node(0), patientA.accessToken, `Consent/${String(consent.id)}`, { method: 'PUT', body: change(consent) })
  }
  const nothingWrittenToA = async () => {
    const probe = await fhir(env(), node(0), patientA.accessToken, `Observation?code:text=${MARKER}`)
    expect(probe.status).toBe(200)
    expect(isRecord(probe.body) && Array.isArray(probe.body.entry) ? probe.body.entry.length : 0).toBe(0)
  }

  beforeAll(async () => {
    manifestB = await patientManifest(env(), PATIENT_B, B)
    patientA = await userToken(env(), node(0), seeded(PATIENT_A), 'openid fhirUser patient/*.*')
    patientB = await userToken(env(), node(0), PATIENT_B, 'openid fhirUser patient/*.*')
    doctor = await userToken(env(), node(0), seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    doctorWriter = await userToken(env(), node(0), seeded(PRACTITIONER), 'openid fhirUser user/*.*')
    ledgerA = new ConsentLedger(env(), () => patientA.accessToken)
    ledgerB = new ConsentLedger(env(), () => patientB.accessToken)
    expiring = await mintedShare(env(), node(0), patientA.accessToken, { expiresInMinutes: 1 })
    expiringToken = await sessionToken(env(), node(1), expiring)
    share = await mintedShare(env(), node(0), patientA.accessToken)
    shareToken = await sessionToken(env(), node(1), share)
  })

  afterAll(async () => {
    await ledgerA.retireAll(node(0))
    await ledgerB.retireAll(node(0))
  })

  describe('who may mint a share', () => {
    it.serial('refuses a caller without a token, and a practitioner or backend service, who are not the patient', async () => {
      const system = tokensFrom(await backendToken(env(), node(1), await clientAssertion(env())))
      const attempts = [
        await mintShare(env(), node(0), ''),
        await mintShare(env(), node(1), doctor.accessToken),
        await mintShare(env(), node(0), system.accessToken),
      ]
      expect(attempts.map((res) => res.status)).toEqual([401, 403, 403])
    })

    it.serial('refuses the patient\'s own app a link that hands on more than its token grants', async () => {
      const narrow = await userToken(env(), node(0), seeded(PATIENT_A), `openid fhirUser ${NARROW_SCOPES[0]}`)
      const identityOnly = await userToken(env(), node(1), seeded(PATIENT_A), 'openid fhirUser')
      const readOnly = await userToken(env(), node(0), seeded(PATIENT_A), 'openid fhirUser patient/*.read')
      for (const at of env().nodes) {
        expect((await mintShare(env(), at, narrow.accessToken)).status).toBe(403)
        expect((await mintShare(env(), at, identityOnly.accessToken)).status).toBe(403)
        expect((await mintShare(env(), at, readOnly.accessToken, { writeScope: { dicom: true } })).status).toBe(403)
      }
      expect((await mintShare(env(), node(1), readOnly.accessToken)).status).toBe(200)
    })

    it.serial('mints for the patient the token speaks for, whatever patient the body names', async () => {
      const res = await mintShare(env(), node(1), patientB.accessToken, { patient: A, patientId: A })
      if (res.status !== 200) return expect(refusedStatus(res)).toBe(true)
      const link = shareLinkOf(res)
      const document = await accessDocument(env(), node(0), link)
      expect(document.patient).toBe(B)
      expect((await shareFhir(env(), node(0), document.token, `Patient/${A}`)).status).toBeOneOf([403, 404])
    })

    it.serial('leaves consent decisions as they were: the practitioner gains no access to Patient B, nor loses it to Patient A', async () => {
      await mintedShare(env(), node(0), patientB.accessToken)
      for (const at of env().nodes) {
        expect((await fhir(env(), at, doctor.accessToken, `Patient/${B}`)).status).toBe(403)
        expect((await fhir(env(), at, doctor.accessToken, `Patient/${A}`)).status).toBe(200)
      }
    })
  })

  describe('a share link reaches only its patient', () => {
    it.serial('opens on the node that did not mint it and reads Patient A there (control)', async () => {
      for (const at of env().nodes) expect((await shareFhir(env(), at, shareToken, `Patient/${A}`)).status).toBe(200)
    })

    const reaches = [
      `Patient/${B}`, `Patient/${B}/Observation`, `Patient/${B}/$everything`, `Observation?patient=${B}`, `Observation?subject=Patient/${B}`,
      `Observation?patient=${A}&patient=${B}`, `Observation?patient=${A},${B}`, `Patient?_id=${B}`, `Observation?patient.identifier=${B}`,
      `Observation?_has:Patient:link:_id=${B}`, `Patient/${A}/$everything?_include=*`, `Observation?patient=${A}&_include=Observation:subject`,
    ]
    for (const path of reaches) {
      it.serial(`returns nothing of Patient B for ${path}`, async () => {
        for (const at of env().nodes) {
          const res = await shareFhir(env(), at, shareToken, path)
          expect(res.status).toBeLessThan(500)
          expect(leaks(manifestB, res), at).toEqual([])
        }
      })
    }

    it.serial('refuses an operation on a past version of a record outside the shared patient', async () => {
      for (const at of env().nodes) {
        for (const path of [`${B_OBSERVATION}/_history/1/$meta`, `${B_OBSERVATION}/_history/1/$diff`, `Patient/${B}/_history/1/$meta`]) {
          const res = await shareFhir(env(), at, shareToken, path)
          expect(res.status, `${path} on ${at}: ${res.text.slice(0, 160)}`).toBeGreaterThanOrEqual(400)
          expect(res.status, `${path} on ${at}`).toBeLessThan(500)
        }
      }
    })

    it.serial('refuses dot segments and encoded slashes that would climb out of the shared record', async () => {
      for (const target of [`/api/shl/fhir/Patient/${A}/../${B}`, `/api/shl/fhir/Patient/${A}/..%2F${B}`, `/api/shl/fhir/Patient%2F${B}`, `/api/shl/fhir/../../fhir/Patient/${B}`]) {
        for (const at of env().nodes) {
          const res = await rawHttp(at, 'GET', target, [['Host', new URL(at).host], ['Authorization', `Bearer ${shareToken}`], ['Accept', 'application/fhir+json']])
          expect(leaks(manifestB, res), `${at}${target}`).toEqual([])
        }
      }
    })

    it.serial('refuses a forged session token, a SMART access token in its place, and the session token at the FHIR endpoint', async () => {
      for (const at of env().nodes) {
        expect((await shareFhir(env(), at, 'forged-session-token', `Patient/${A}`)).status).toBe(401)
        expect((await shareFhir(env(), at, patientA.accessToken, `Patient/${A}`)).status).toBe(401)
        expect((await fhir(env(), at, shareToken, `Patient/${A}`)).status).toBe(401)
      }
    })
  })

  describe('writes through a share', () => {
    it.serial('refuses every write through a read-only link and its attestation', async () => {
      const observation = observationIn(A, MARKER)
      for (const at of env().nodes) {
        const attempts = [
          await shareFhir(env(), at, shareToken, 'Observation', { body: observation }),
          await shareFhir(env(), at, shareToken, `Observation?identifier=${MARKER}`, { method: 'PUT', body: observation }),
          await shareFhir(env(), at, shareToken, `ImagingStudy?identifier=urn:oid:1.2.3.${Date.now()}`, { method: 'PUT', body: { resourceType: 'ImagingStudy', status: 'available', subject: { reference: `Patient/${A}` } } }),
          await shareFhir(env(), at, shareToken, `Patient/${A}`, { method: 'DELETE' }),
          await shareFhir(env(), at, shareToken, `Patient/${A}`, { method: 'PATCH', body: [{ op: 'replace', path: '/active', value: false }] }),
          await attest(env(), at, shareToken),
        ]
        for (const res of attempts) expect(writeRefused(res), `${res.status} ${res.text.slice(0, 200)}`).toBe(true)
      }
      await nothingWrittenToA()
    })

    it.serial('keeps a link read-only after its patient widens the share Consent to collect', async () => {
      const widened = await putShareConsent(share, (consent) => ({
        ...consent,
        provision: grant({ display: 'Any holder of the share link' }, [{ type: 'permit', action: [action('access'), action('collect'), action('correct')] }]),
      }))
      expect(widened.status).toBe(200)
      for (const at of env().nodes) {
        expect((await attest(env(), at, shareToken)).status).toBe(403)
        expect(writeRefused(await shareFhir(env(), at, shareToken, 'Observation', { body: observationIn(A, MARKER) }))).toBe(true)
      }
      await nothingWrittenToA()
    })

    it.serial('confines an upload link to ImagingStudy filed by identifier, before and after it is signed, and signs only once', async () => {
      const upload = await mintedShare(env(), node(0), patientA.accessToken, { writeScope: { dicom: true } })
      const token = await sessionToken(env(), node(1), upload)
      const unsigned = await shareFhir(env(), node(0), token, `ImagingStudy?identifier=urn:oid:1.2.3.${Date.now()}`, { method: 'PUT', body: { resourceType: 'ImagingStudy', status: 'available', subject: { reference: `Patient/${A}` } } })
      expect(unsigned.status).toBe(403)
      expect((await attest(env(), node(1), token)).status).toBe(200)
      expect((await attest(env(), node(0), token)).status).toBe(409)
      for (const at of env().nodes) {
        const attempts = [
          await shareFhir(env(), at, token, 'Observation', { body: observationIn(A, MARKER) }),
          await shareFhir(env(), at, token, `Observation?identifier=${MARKER}`, { method: 'PUT', body: observationIn(A, MARKER) }),
          await shareFhir(env(), at, token, 'ImagingStudy/adversarial-study', { method: 'PUT', body: { resourceType: 'ImagingStudy', id: 'adversarial-study', status: 'available', subject: { reference: `Patient/${A}` } } }),
          await shareFhir(env(), at, token, `ImagingStudy?identifier=urn:oid:1.2.3.${Date.now()}`, { method: 'PUT', body: { resourceType: 'ImagingStudy', status: 'available', subject: { reference: `Patient/${B}` } } }),
        ]
        for (const res of attempts) expect(writeRefused(res), `${res.status} ${res.text.slice(0, 200)}`).toBe(true)
      }
      await nothingWrittenToA()
    })

    it.serial('takes uploads at studies through a signed link for new studies only, and files no ImagingStudy naming another patient\'s study', async () => {
      const upload = await mintedShare(env(), node(0), patientA.accessToken, { writeScope: { dicom: true } })
      const token = await sessionToken(env(), node(1), upload)
      expect((await attest(env(), node(0), token)).status).toBe(200)
      const studyB = seededStudyUid(STUDY_B)
      const stow = (at: string, studyUids: string[]) => fhir(env(), at, token, `${env().publicUrl}/api/shl/dicomweb/studies`, {
        method: 'POST', raw: stowBody(studyUids.map((studyUid, i) => dicomInstance({ studyUid, sopUid: `${studyUid}.${Date.now()}.${i}` }))), headers: { 'content-type': STOW_CONTENT_TYPE },
      })
      for (const at of env().nodes) {
        const fresh = `2.25.${Date.now()}${Math.floor(Math.random() * 1_000_000)}`
        const stored = await stow(at, [fresh])
        expect(stored.status, `${at}: ${stored.text.slice(0, 200)}`).toBe(200)
        for (const studies of [[studyB], [fresh, studyB]]) expect((await stow(at, studies)).status, studies.join(' ')).toBe(403)
        const claim = await shareFhir(env(), at, token, `ImagingStudy?identifier=urn:oid:${studyB}`, {
          method: 'PUT', body: { resourceType: 'ImagingStudy', status: 'available', subject: { reference: `Patient/${A}` }, identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${studyB}` }] },
        })
        expect(writeRefused(claim), `${claim.status} ${claim.text.slice(0, 200)}`).toBe(true)
      }
      const filed = await fhir(env(), node(0), patientA.accessToken, `ImagingStudy?identifier=urn:oid:${studyB}`)
      expect(isRecord(filed.body) && Array.isArray(filed.body.entry) ? filed.body.entry.length : 0).toBe(0)
    })
  })

  describe('share Consents written by someone else', () => {
    const shareConsent = (patientId: string) => patientConsent(patientId, grant(DOCTOR, [permitAccess()]), {
      identifier: [{ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: crypto.randomUUID() }],
      category: [{ coding: [{ system: 'http://loinc.org', code: '59284-0' }] }, SHARE_CATEGORY],
    })

    it.serial('refuses the practitioner a share Consent in Patient B\'s record, and Patient B one in Patient A\'s', async () => {
      for (const at of env().nodes) {
        expect((await fhir(env(), at, doctorWriter.accessToken, 'Consent', { body: shareConsent(B) })).status).toBe(403)
        expect((await fhir(env(), at, patientB.accessToken, 'Consent', { body: shareConsent(A) })).status).toBe(403)
      }
      expect((await fhir(env(), node(0), doctor.accessToken, `Patient/${B}`)).status).toBe(403)
    })

    it.serial('grants nothing and vetoes nothing through a link holder named by display only', async () => {
      await ledgerB.write(node(0), patientConsent(B, grant({ display: 'Any holder of the share link' }, [permitAccess()]), {
        identifier: [{ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: crypto.randomUUID() }],
        category: [SHARE_CATEGORY],
      }))
      expect((await fhir(env(), node(0), doctor.accessToken, `Patient/${B}`)).status).toBe(403)
      await ledgerA.write(node(0), patientConsent(A, { type: 'deny', actor: [actor('IRCP', { display: 'Any holder of the share link' })] }))
      expect((await fhir(env(), node(0), doctor.accessToken, `Patient/${A}`)).status).toBe(200)
    })
  })

  describe('passcodes', () => {
    it.serial(`counts wrong guesses on both nodes against one limit of ${MAX_PASSCODE_ATTEMPTS}, and a right guess gives its attempt back`, async () => {
      const link = await mintedShare(env(), node(0), patientA.accessToken, { passcode: PASSCODE })
      const asked = await openShare(env(), node(0), link)
      expect(asked.status).toBe(401)
      expect(asked.body).toEqual({ remainingAttempts: MAX_PASSCODE_ATTEMPTS })
      expect((await openShare(env(), node(0), link, { passcode: 'wrong-1' })).body).toEqual({ remainingAttempts: MAX_PASSCODE_ATTEMPTS - 1 })
      expect((await openShare(env(), node(1), link, { passcode: 'wrong-2' })).body).toEqual({ remainingAttempts: MAX_PASSCODE_ATTEMPTS - 2 })
      expect((await openShare(env(), node(1), link, { passcode: PASSCODE })).status).toBe(200)
      expect((await openShare(env(), node(0), link, { passcode: 'wrong-3' })).body).toEqual({ remainingAttempts: MAX_PASSCODE_ATTEMPTS - 3 })
    })

    it.serial('locks the link on both nodes after parallel guesses spread over the nodes, even for the right passcode', async () => {
      const link = await mintedShare(env(), node(0), patientA.accessToken, { passcode: PASSCODE })
      const guesses = await Promise.all(Array.from({ length: MAX_PASSCODE_ATTEMPTS + 6 }, (_, i) => openShare(env(), node(i), link, { passcode: `wrong-${i}` })))
      expect(guesses.filter((res) => res.status === 200)).toEqual([])
      expect(guesses.filter((res) => res.status === 401).length).toBeLessThanOrEqual(MAX_PASSCODE_ATTEMPTS)
      for (const at of env().nodes) expect((await openShare(env(), at, link, { passcode: PASSCODE })).status).toBe(404)
    })
  })

  describe('revocation and expiry', () => {
    const deleteShareConsent = async (link: ShareLink) => {
      const removed = await fhir(env(), node(0), patientA.accessToken, `Consent/${String((await shareConsentOf(link)).id)}`, { method: 'DELETE' })
      expect(removed.status, removed.text.slice(0, 200)).toBeLessThan(300)
    }
    const decoyIn = (patientId: string, link: ShareLink, status: 'active' | 'inactive') => patientConsent(patientId, grant({ display: 'Any holder of the share link' }, [permitAccess()]), {
      status, identifier: [{ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: link.id }], category: [SHARE_CATEGORY],
    })
    const settlesRefused = async (link: ShareLink, token: string) => {
      const refused = async (at: string) => refusedStatus(await shareFhir(env(), at, token, `Patient/${A}`))
      for (const at of env().nodes) expect(await elapsedUntil(() => refused(at), REVOCATION_BOUND_MS)).toBeLessThanOrEqual(REVOCATION_BOUND_MS)
      for (const at of env().nodes) expect((await openShare(env(), at, link)).status).toBe(404)
    }

    it.serial(`honours a revocation taken on node 1 on node 2 within ${REVOCATION_BOUND_MS} ms`, async () => {
      const link = await mintedShare(env(), node(0), patientA.accessToken)
      const token = await sessionToken(env(), node(0), link)
      for (const at of env().nodes) expect((await shareFhir(env(), at, token, `Patient/${A}`)).status).toBe(200)
      expect((await putShareConsent(link, (consent) => ({ ...consent, status: 'inactive' }))).status).toBe(200)
      await settlesRefused(link, token)
      for (const at of env().nodes) expect((await shareFhir(env(), at, token, `Observation?patient=${A}`)).status).toBeOneOf([401, 410])
    })

    it.serial(`treats a deleted share Consent as a revocation on both nodes within ${REVOCATION_BOUND_MS} ms`, async () => {
      const link = await mintedShare(env(), node(0), patientA.accessToken)
      const token = await sessionToken(env(), node(1), link)
      for (const at of env().nodes) expect((await shareFhir(env(), at, token, `Patient/${A}`)).status).toBe(200)
      await deleteShareConsent(link)
      await settlesRefused(link, token)
    })

    it.serial('keeps a link withdrawn by its patient closed, whatever Consent another patient files under its identifier', async () => {
      const link = await mintedShare(env(), node(0), patientA.accessToken)
      const token = await sessionToken(env(), node(1), link)
      await ledgerB.write(node(0), decoyIn(B, link, 'active'))
      await deleteShareConsent(link)
      await settlesRefused(link, token)
    })

    it.serial('keeps a standing link open when another patient files a withdrawn Consent under its identifier', async () => {
      const link = await mintedShare(env(), node(0), patientA.accessToken)
      const token = await sessionToken(env(), node(1), link)
      await ledgerB.write(node(0), decoyIn(B, link, 'inactive'))
      await Bun.sleep(REVOCATION_BOUND_MS)
      for (const at of env().nodes) {
        expect((await shareFhir(env(), at, token, `Patient/${A}`)).status).toBe(200)
        expect((await openShare(env(), at, link)).status).toBe(200)
      }
    })

    it.serial('refuses an expired link\'s manifest and session on both nodes', async () => {
      await Bun.sleep(Math.max(0, expiring.expiresAt - Date.now() + 1_500))
      for (const at of env().nodes) {
        expect((await openShare(env(), at, expiring)).status).toBe(404)
        const res = await shareFhir(env(), at, expiringToken, `Patient/${A}`)
        expect(res.status).toBeOneOf([401, 410])
      }
    })
  })
})
