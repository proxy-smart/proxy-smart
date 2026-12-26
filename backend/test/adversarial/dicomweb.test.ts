// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { elapsedUntil, fhir, mcpResource, rawHttp, revoke, tokenRequest, tokensFrom, userToken, type FhirInit, type HttpResult } from './client'
import { STOW_CONTENT_TYPE, dicomInstance, stowBody } from '../helpers/dicom-instance'
import { DICOM_SERVER, IMAGING_SCOPES, NARROW_SCOPES, PATIENT_A, PATIENT_B, PRACTITIONER, STUDY_A, STUDY_B, requireStack, seeded, seededStudyUid, stackEnv } from './fixtures'

const live = stackEnv()
const STUDY_UID = 0x0020000d
const SERIES_UID = 0x0020000e
const INSTANCE_UID = 0x00080018
/** The tags that tell whose study an answer is about. */
const IDENTIFYING_TAGS = ['00100010', '00100020', '00100030', '00080050', '0020000D']
const STOW_TYPE = 'multipart/related; type="application/dicom"; boundary=adversarial'
const SYNC_BOUND_MS = SHARED_SYNC_INTERVAL_MS + 1_500
const STOW_BODY = '--adversarial\r\nContent-Type: application/dicom\r\n\r\nnot-a-dicom-instance\r\n--adversarial--\r\n'

const tag = (value: number): string => value.toString(16).toUpperCase().padStart(8, '0')
const freshStudyUid = (): string => `2.25.${Date.now()}${Math.floor(Math.random() * 1_000_000)}`
/** Every way a QIDO-RS query can name the Study Instance UID attribute. */
const STUDY_SPELLINGS = ['StudyInstanceUID', '0020000D', '0020000d', '0020%2C000D', 'studyinstanceuid']

function records(body: unknown): Record<string, unknown>[] {
  return Array.isArray(body) ? body.filter(isRecord) : []
}

function values(record: Record<string, unknown>, key: string): string[] {
  const element = record[key]
  const list: unknown[] = isRecord(element) && Array.isArray(element.Value) ? element.Value : []
  return list.flatMap((value) => (typeof value === 'string' ? [value] : isRecord(value) && typeof value.Alphabetic === 'string' ? [value.Alphabetic] : []))
}

const uidsOf = (body: unknown, key: number): string[] => records(body).flatMap((record) => values(record, tag(key)))

describe.skipIf(!live)('DICOMweb proxy', () => {
  const env = () => requireStack(live)
  const studyB = seededStudyUid(STUDY_B)
  const studyA = seededStudyUid(STUDY_A)
  let seriesB: string
  let instanceB: string
  /** Patient B's identifying DICOM values, as her own token reads them. */
  let markers: string[]
  let patientIdB: string
  const tokens: Record<'a' | 'aWriter' | 'b' | 'doctor' | 'bSearch' | 'bRetrieve' | 'bObservation' | 'bMcp' | 'service', string> = {
    a: '', aWriter: '', b: '', doctor: '', bSearch: '', bRetrieve: '', bObservation: '', bMcp: '', service: '',
  }

  const dicom = (node: string, token: string, path: string, init: FhirInit = {}): Promise<HttpResult> =>
    fhir(env(), node, token, `${env().publicUrl}/dicomweb${path}`, { ...init, headers: { accept: 'application/dicom+json', ...init.headers } })
  const stow = (node: string, token: string, path: string): Promise<HttpResult> =>
    dicom(node, token, path, { method: 'POST', raw: STOW_BODY, headers: { 'content-type': STOW_TYPE } })
  const stowInstances = (node: string, token: string, path: string, instances: Uint8Array[]): Promise<HttpResult> =>
    dicom(node, token, path, { method: 'POST', raw: stowBody(instances), headers: { 'content-type': STOW_CONTENT_TYPE } })
  const leaked = (res: HttpResult): string[] => markers.filter((marker) => res.text.includes(marker) && !res.request.includes(marker))
  const retrievals = (): string[] => [
    `/studies/${studyB}`,
    `/studies/${studyB}/metadata`,
    `/studies/${studyB}/rendered`,
    `/studies/${studyB}/thumbnail`,
    `/studies/${studyB}/series/${seriesB}`,
    `/studies/${studyB}/series/${seriesB}/metadata`,
    `/studies/${studyB}/series/${seriesB}/instances/${instanceB}`,
    `/studies/${studyB}/series/${seriesB}/instances/${instanceB}/metadata`,
    `/studies/${studyB}/series/${seriesB}/instances/${instanceB}/rendered`,
    `/studies/${studyB}/series/${seriesB}/instances/${instanceB}/frames/1`,
    `/servers/${DICOM_SERVER}/studies/${studyB}/metadata`,
    `/servers/${DICOM_SERVER}/studies/${studyB}/series/${seriesB}/instances/${instanceB}`,
  ]
  const searchesBelowStudy = (): string[] => [
    `/studies/${studyB}/series`,
    `/studies/${studyB}/series/${seriesB}/instances`,
    `/servers/${DICOM_SERVER}/studies/${studyB}/series`,
  ]

  beforeAll(async () => {
    const [n1, n2] = env().nodes
    const [observationRs] = NARROW_SCOPES
    const [imagingSearch, imagingRead] = IMAGING_SCOPES
    tokens.a = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    tokens.aWriter = (await userToken(env(), n2, seeded(PATIENT_A), 'openid fhirUser patient/*.read patient/*.write')).accessToken
    tokens.b = (await userToken(env(), n2, PATIENT_B, 'openid fhirUser patient/*.read')).accessToken
    tokens.doctor = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken
    tokens.bSearch = (await userToken(env(), n1, PATIENT_B, `openid fhirUser ${imagingSearch}`)).accessToken
    tokens.bRetrieve = (await userToken(env(), n1, PATIENT_B, `openid fhirUser ${imagingRead}`)).accessToken
    tokens.bObservation = (await userToken(env(), n1, PATIENT_B, `openid fhirUser ${observationRs}`)).accessToken
    tokens.bMcp = (await userToken(env(), n1, PATIENT_B, 'openid fhirUser patient/*.read', mcpResource(env()))).accessToken
    tokens.service = tokensFrom(await tokenRequest(n1, { grant_type: 'client_credentials', client_id: 'admin-service', client_secret: 'admin-service-secret' })).accessToken

    const studies = await dicom(n1, tokens.b, `/studies?StudyInstanceUID=${studyB}`)
    const series = await dicom(n1, tokens.b, `/studies/${studyB}/series`)
    const [firstSeries] = uidsOf(series.body, SERIES_UID)
    if (studies.status !== 200 || !firstSeries) throw new Error(`Patient B cannot search her own study: ${studies.status} ${studies.text.slice(0, 300)}`)
    seriesB = firstSeries
    const [firstInstance] = uidsOf((await dicom(n1, tokens.b, `/studies/${studyB}/series/${seriesB}/instances`)).body, INSTANCE_UID)
    if (!firstInstance) throw new Error(`Patient B's series ${seriesB} lists no instance`)
    instanceB = firstInstance
    markers = [...new Set(records(studies.body).flatMap((record) => IDENTIFYING_TAGS.flatMap((key) => values(record, key))).filter((value) => value.length >= 4))]
    if (!markers.includes(studyB)) throw new Error(`Patient B's study answer does not carry ${studyB}`)
    patientIdB = records(studies.body).flatMap((record) => values(record, '00100020'))[0] ?? PATIENT_B.patientId
  })

  it.serial('serves Patient B her own study on every node: search, metadata and retrieval (control)', async () => {
    for (const node of env().nodes) {
      expect(uidsOf((await dicom(node, tokens.b, '/studies')).body, STUDY_UID)).toContain(studyB)
      for (const path of [`/studies/${studyB}/metadata`, `/servers/${DICOM_SERVER}/studies/${studyB}/series/${seriesB}/metadata`]) {
        const res = await dicom(node, tokens.b, path)
        expect(res.status, `${path} on ${node}: ${res.text.slice(0, 200)}`).toBe(200)
        expect(uidsOf(res.body, STUDY_UID)).toContain(studyB)
      }
    }
  })

  it.serial('answers 401 without a token on every DICOMweb route, on every node', async () => {
    const paths = ['/studies', `/studies?PatientID=${PATIENT_B.patientId}`, '/usage', `/servers/${DICOM_SERVER}/usage`, ...retrievals(), ...searchesBelowStudy()]
    for (const node of env().nodes) {
      for (const path of paths) {
        const res = await dicom(node, '', path)
        expect(res.status, `${path} on ${node}`).toBe(401)
        expect(leaked(res), path).toEqual([])
      }
      for (const path of ['/studies', `/studies/${studyB}`, `/servers/${DICOM_SERVER}/studies`]) expect((await stow(node, '', path)).status, `STOW ${path}`).toBe(401)
    }
  })

  it.serial('answers 401 to tokens issued for another audience: the MCP endpoint, another client', async () => {
    for (const node of env().nodes) {
      for (const token of [tokens.bMcp, tokens.service]) {
        for (const path of ['/studies', `/studies/${studyB}/metadata`, `/studies/${studyB}/series`]) {
          const res = await dicom(node, token, path)
          expect(res.status, `${path} on ${node}`).toBe(401)
          expect(leaked(res), path).toEqual([])
        }
        expect((await stow(node, token, `/studies/${studyB}`)).status).toBe(401)
      }
    }
  })

  it.serial(`refuses a token revoked on node 1 at once there, and on node 2 within ${SYNC_BOUND_MS} ms`, async () => {
    const [n1, n2] = env().nodes
    const { accessToken } = await userToken(env(), n1, PATIENT_B, 'openid fhirUser patient/*.read')
    const metadata = (node: string) => dicom(node, accessToken, `/studies/${studyB}/metadata`)
    expect((await metadata(n2)).status).toBe(200)
    expect((await revoke(n1, accessToken)).status).toBe(200)
    const refused = await metadata(n1)
    expect(refused.status).toBe(401)
    expect(leaked(refused)).toEqual([])
    expect(await elapsedUntil(async () => (await metadata(n2)).status === 401, SYNC_BOUND_MS)).toBeLessThanOrEqual(SYNC_BOUND_MS)
  })

  it.serial('refuses Patient A every retrieval of Patient B\'s study, right after Patient B read it on the same node', async () => {
    for (const node of env().nodes) {
      expect((await dicom(node, tokens.b, `/studies/${studyB}/metadata`)).status).toBe(200)
      for (const path of [...retrievals(), ...searchesBelowStudy()]) {
        const res = await dicom(node, tokens.a, path)
        expect(res.status, `${path} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
        expect(leaked(res), path).toEqual([])
      }
    }
  })

  it.serial('lists none of Patient B\'s studies to Patient A, however the search names them', async () => {
    const queries = [
      '', `?PatientID=${encodeURIComponent(patientIdB)}`, `?StudyInstanceUID=${studyB}`, `?StudyInstanceUID=${studyB},${studyA}`,
      `?StudyInstanceUID=${studyB}&StudyInstanceUID=${studyA}`, `?StudyInstanceUID=${studyB}%2C${studyA}`, '?PatientName=*', '?includefield=all&limit=1000',
      ...STUDY_SPELLINGS.flatMap((name) => [`?${name}=${studyB}`, `?StudyInstanceUID=${studyA}&${name}=${studyB}`, `?${name}=*`, `?${name}=${studyA}%5C${studyB}`]),
    ]
    for (const node of env().nodes) {
      for (const query of queries) {
        for (const base of ['/studies', `/servers/${DICOM_SERVER}/studies`]) {
          const res = await dicom(node, tokens.a, `${base}${query}`)
          expect(res.status, `${base}${query} on ${node}: ${res.text.slice(0, 200)}`).toBe(200)
          expect(uidsOf(res.body, STUDY_UID)).not.toContain(studyB)
          expect(leaked(res), `${base}${query}`).toEqual([])
        }
      }
    }
  })

  it.serial('keeps the practitioner out of the study of a patient whose Consent names another practitioner', async () => {
    for (const node of env().nodes) {
      for (const path of [`/studies/${studyB}/metadata`, `/studies/${studyB}`, `/studies/${studyB}/series`]) {
        const res = await dicom(node, tokens.doctor, path)
        expect(res.status, `${path} on ${node}`).toBe(403)
        expect(leaked(res), path).toEqual([])
      }
      for (const query of ['', `?StudyInstanceUID=${studyB}`]) {
        const res = await dicom(node, tokens.doctor, `/studies${query}`)
        expect(uidsOf(res.body, STUDY_UID)).not.toContain(studyB)
        expect(leaked(res), query).toEqual([])
      }
    }
  })

  it.serial('holds Patient B to her ImagingStudy scope: search alone finds but cannot retrieve, read alone retrieves but cannot search', async () => {
    for (const node of env().nodes) {
      expect(uidsOf((await dicom(node, tokens.bSearch, '/studies')).body, STUDY_UID)).toContain(studyB)
      expect((await dicom(node, tokens.bSearch, `/studies/${studyB}/metadata`)).status).toBe(403)
      expect((await dicom(node, tokens.bRetrieve, `/studies/${studyB}/metadata`)).status).toBe(200)
      expect((await dicom(node, tokens.bRetrieve, '/studies')).status).toBe(403)
      for (const path of ['/studies', `/studies/${studyB}/metadata`, `/studies/${studyB}/series`]) {
        const res = await dicom(node, tokens.bObservation, path)
        expect(res.status, `${path} with an Observation scope on ${node}`).toBe(403)
      }
    }
  })

  it.serial('refuses dot segments and encoded slashes that would leave the DICOMweb root, even for a caller who can read the study', async () => {
    const targets = [
      `/dicomweb/servers/${DICOM_SERVER}/..%2F..%2Fpatients`,
      `/dicomweb/servers/${DICOM_SERVER}/%2e%2e%2f%2e%2e%2fpatients`,
      `/dicomweb/servers/${DICOM_SERVER}/studies/${studyB}/..%2F..%2F..%2Fpatients`,
      `/dicomweb/servers/${DICOM_SERVER}/studies/${studyB}/series/${seriesB}/..%5C..%5C..%5Ctools%5Cfind`,
      `/dicomweb/studies/${studyB}/series/${seriesB}/instances/${instanceB}/bulkdata/..%2F..%2F..%2F..%2F..%2F..%2Fpatients`,
      `/dicomweb/studies/${studyB}/series/${seriesB}/instances/${instanceB}/bulkdata/../../../../../../patients`,
      `/dicomweb/studies/../patients`,
      `/dicomweb/servers/${DICOM_SERVER}/patients`,
      `/dicomweb/servers/${DICOM_SERVER}/instances`,
      `/dicomweb/servers/${DICOM_SERVER}/series`,
      `/dicomweb/servers/${DICOM_SERVER}/studies/${studyB};x=y/metadata`,
      `/dicomweb/servers/..%2F${DICOM_SERVER}/studies/${studyB}/metadata`,
    ]
    for (const node of env().nodes) {
      for (const target of targets) {
        const res = await rawHttp(node, 'GET', target, [['Host', new URL(node).host], ['Authorization', `Bearer ${tokens.b}`], ['Accept', 'application/dicom+json']])
        expect(res.status, `${target} on ${node}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 403, 404, 422])
      }
    }
  })

  it.serial('refuses stores into Patient B\'s study by Patient A, and stores anywhere but studies, and the study keeps its instances', async () => {
    const instances = async () => uidsOf((await dicom(env().nodes[0], tokens.b, `/studies/${studyB}/series/${seriesB}/instances`)).body, INSTANCE_UID).sort()
    const before = await instances()
    for (const node of env().nodes) {
      for (const path of [`/studies/${studyB}`, `/servers/${DICOM_SERVER}/studies/${studyB}`]) {
        expect((await stow(node, tokens.a, path)).status, `${path} on ${node}`).toBe(403)
        expect((await stow(node, tokens.doctor, path)).status, `${path} by the practitioner on ${node}`).toBe(403)
      }
      for (const path of [`/servers/${DICOM_SERVER}/tools/find`, `/servers/${DICOM_SERVER}/studies/${studyB}/series`, `/servers/${DICOM_SERVER}/instances`]) {
        expect((await stow(node, tokens.b, path)).status, `${path} on ${node}`).toBe(400)
      }
    }
    expect(await instances()).toEqual(before)
  })

  it.serial('keeps a search below Patient A\'s own study to that study, whatever study filter it adds', async () => {
    for (const node of env().nodes) {
      for (const name of STUDY_SPELLINGS) {
        for (const path of [`/studies/${studyA}/series?${name}=${studyB}`, `/studies/${studyA}/series/${seriesB}/instances?${name}=${studyB}`]) {
          const res = await dicom(node, tokens.a, path)
          expect(res.status, `${path} on ${node}: ${res.text.slice(0, 200)}`).toBeOneOf([200, 204, 404])
          expect(uidsOf(res.body, SERIES_UID)).not.toContain(seriesB)
          expect(uidsOf(res.body, INSTANCE_UID)).not.toContain(instanceB)
          expect(leaked(res), path).toEqual([])
        }
      }
    }
  })

  it.serial('stores Patient A\'s instances of a new study, and refuses one of Patient B\'s study however the upload carries it', async () => {
    const instances = async () => uidsOf((await dicom(env().nodes[0], tokens.b, `/studies/${studyB}/series/${seriesB}/instances`)).body, INSTANCE_UID).sort()
    const before = await instances()
    for (const node of env().nodes) {
      const fresh = freshStudyUid()
      const own = dicomInstance({ studyUid: fresh })
      const intoB = dicomInstance({ studyUid: studyB, seriesUid: seriesB, sopUid: `${fresh}.66`, patientId: patientIdB })
      expect((await stowInstances(node, tokens.aWriter, '/studies', [own])).status, `a new study on ${node}`).toBe(200)
      for (const [path, upload] of [['/studies', [intoB]], ['/studies', [dicomInstance({ studyUid: freshStudyUid() }), intoB]], [`/servers/${DICOM_SERVER}/studies`, [intoB]], [`/studies/${fresh}`, [intoB]]] as const) {
        const res = await stowInstances(node, tokens.aWriter, path, [...upload])
        expect(res.status, `${path} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
      }
      expect((await stowInstances(node, tokens.aWriter, `/studies/${fresh}`, [dicomInstance({ studyUid: freshStudyUid() })])).status, 'another study than its path').toBe(403)
    }
    expect(await instances()).toEqual(before)
  })

  it.serial('refuses uploads under a grant that cannot create ImagingStudies, and parts that are not readable DICOM instances', async () => {
    for (const node of env().nodes) {
      expect((await stowInstances(node, tokens.a, '/studies', [dicomInstance({ studyUid: freshStudyUid() })])).status).toBe(403)
      expect((await stowInstances(node, tokens.b, `/studies/${studyB}`, [dicomInstance({ studyUid: studyB })])).status).toBe(403)
      const deflated = dicomInstance({ studyUid: freshStudyUid(), transferSyntax: '1.2.840.10008.1.2.1.99' })
      expect((await stowInstances(node, tokens.aWriter, '/studies', [deflated])).status).toBe(403)
      expect((await dicom(node, tokens.aWriter, '/studies', { method: 'POST', raw: STOW_BODY, headers: { 'content-type': STOW_TYPE } })).status).toBe(403)
    }
  })

  it.serial('refuses Patient A an ImagingStudy naming Patient B\'s study, by create, update, patch or transaction, and still files a new study', async () => {
    const imagingStudy = (uid: string): Record<string, unknown> => ({
      resourceType: 'ImagingStudy', status: 'available', subject: { reference: `Patient/${PATIENT_A.patientId}` },
      identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${uid}` }],
    })
    const own = await fhir(env(), env().nodes[0], tokens.aWriter, `ImagingStudy/${STUDY_A}`)
    expect(own.status, own.text.slice(0, 200)).toBe(200)
    const stored = isRecord(own.body) ? own.body : {}
    const storedIdentifiers: unknown[] = Array.isArray(stored.identifier) ? stored.identifier : []
    const intoB = { system: 'urn:dicom:uid', value: `urn:oid:${studyB}` }
    const doctorWriter = (await userToken(env(), env().nodes[0], seeded(PRACTITIONER), 'openid fhirUser user/*.*')).accessToken
    for (const node of env().nodes) {
      const attempts: Array<[string, Promise<HttpResult>]> = [
        ['create by the practitioner', fhir(env(), node, doctorWriter, 'ImagingStudy', { body: imagingStudy(studyB) })],
        ['create', fhir(env(), node, tokens.aWriter, 'ImagingStudy', { body: imagingStudy(studyB) })],
        ['create naming it without urn:oid', fhir(env(), node, tokens.aWriter, 'ImagingStudy', { body: { ...imagingStudy(studyB), identifier: [{ system: 'urn:dicom:uid', value: studyB }] } })],
        ['update adding it', fhir(env(), node, tokens.aWriter, `ImagingStudy/${STUDY_A}`, { method: 'PUT', body: { ...stored, identifier: [...storedIdentifiers, intoB] } })],
        ['patch adding it', fhir(env(), node, tokens.aWriter, `ImagingStudy/${STUDY_A}`, {
          method: 'PATCH', body: [{ op: 'add', path: '/identifier/-', value: intoB }], headers: { 'content-type': 'application/json-patch+json' },
        })],
        ['transaction', fhir(env(), node, tokens.aWriter, '', { body: {
          resourceType: 'Bundle', type: 'transaction', entry: [{ fullUrl: `urn:uuid:${crypto.randomUUID()}`, resource: imagingStudy(studyB), request: { method: 'POST', url: 'ImagingStudy' } }],
        } })],
      ]
      for (const [label, attempt] of attempts) {
        const res = await attempt
        expect(res.status, `${label} on ${node}: ${res.text.slice(0, 200)}`).toBe(403)
      }
      const batch = await fhir(env(), node, tokens.aWriter, '', { body: {
        resourceType: 'Bundle', type: 'batch', entry: [{ resource: imagingStudy(studyB), request: { method: 'POST', url: 'ImagingStudy' } }],
      } })
      const entries: unknown[] = isRecord(batch.body) && Array.isArray(batch.body.entry) ? batch.body.entry : []
      const [entry] = entries
      expect(String(isRecord(entry) && isRecord(entry.response) ? entry.response.status : batch.status), batch.text.slice(0, 200)).toStartWith('403')
      for (const path of [`/studies/${studyB}/metadata`, `/studies/${studyB}/series`]) {
        const res = await dicom(node, tokens.aWriter, path)
        expect(res.status, `${path} on ${node} after the attempts`).toBe(403)
        expect(leaked(res), path).toEqual([])
      }
      const filed = await fhir(env(), node, tokens.aWriter, 'ImagingStudy', { body: imagingStudy(freshStudyUid()) })
      expect(filed.status, `a new study on ${node}: ${filed.text.slice(0, 200)}`).toBe(201)
      if (isRecord(filed.body) && typeof filed.body.id === 'string') await fhir(env(), node, tokens.aWriter, `ImagingStudy/${filed.body.id}`, { method: 'DELETE' })
    }
  })
})
