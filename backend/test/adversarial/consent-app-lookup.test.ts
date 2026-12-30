// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { bundleResources } from '../../src/lib/fhir-bundle'
import { fhir, resourcesNaming, send, type HttpResult, type Tokens } from './client'
import { pickerSession } from './browser'
import { ACCESS_REQUEST_TASK } from '../../src/lib/consent/consent-app-access'
import { CONSENT_APP, accessRequest, consentAppSignIn, consentAppToken, consentSettings } from './consent-app-client'
import { CROWD, MRN_TYPE, PATIENT_A, PATIENT_B, PATIENT_C, requireStack, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const C = PATIENT_C.id
const B_LOOKUP = 'name=Berger&birthdate=1995-01-01'
const [C_MRN] = PATIENT_C.identifier
const BROWSING = [
  '', 'name=Berger', 'family=Berger', 'given=Jonas', 'name=Berger&_count=1000', '_sort=-birthdate&_count=1000', '_sort=family',
  'birthdate=1995-01-01', 'birthdate=1961-03-14', 'name=Berger&birthdate=gt1900-01-01', 'name:contains=e&birthdate=1995-01-01',
  'name=Berger,Adversarial&birthdate=1995-01-01', 'identifier:missing=false', 'gender=female', `_id=${B}`, `_id=${C}`,
]
const WIDENING = ['_elements=address,telecom,identifier,extension', '_summary=data', '_summary=false', '_revinclude=Observation:subject', '_include=Patient:general-practitioner']
const KEPT_ELEMENTS = new Set(['resourceType', 'id', 'meta', 'name', 'birthDate', 'gender', 'identifier'])

const patientsIn = (res: HttpResult): Record<string, unknown>[] => (isRecord(res.body) && res.body.resourceType === 'Patient' ? [res.body] : bundleResources(res.body, isRecord))
  .filter((resource) => resource.resourceType === 'Patient')
const patientOf = (res: HttpResult, id: string): Record<string, unknown> | undefined => patientsIn(res).find((patient) => patient.id === id)
const isSubsetted = (patient: Record<string, unknown>): boolean => isRecord(patient.meta) && Array.isArray(patient.meta.tag)
  && patient.meta.tag.some((tag) => isRecord(tag) && tag.code === 'SUBSETTED')
const isMrn = (identifier: unknown): boolean => isRecord(identifier) && isRecord(identifier.type) && Array.isArray(identifier.type.coding)
  && identifier.type.coding.some((coding) => isRecord(coding) && coding.system === MRN_TYPE.system && coding.code === MRN_TYPE.code)

/** Only the elements a consent app may see of a patient who has not consented, marked as a subset. */
function expectTrimmed(patient: Record<string, unknown> | undefined, detail: string): void {
  expect(patient, detail).toBeDefined()
  if (!patient) return
  expect(Object.keys(patient).filter((key) => !KEPT_ELEMENTS.has(key)), detail).toEqual([])
  expect((Array.isArray(patient.identifier) ? patient.identifier : []).filter((identifier) => !isMrn(identifier)), detail).toEqual([])
  expect(isSubsetted(patient), detail).toBe(true)
}

describe.skipIf(!live)('patients the consent app may look up without their consent', () => {
  const env = () => requireStack(live)
  let user: Tokens
  let restore = async () => {}
  const search = (node: string, query: string) => fhir(env(), node, user.accessToken, `Patient?${query}`)
  const pickerSearch = async (node: string, query: string) => {
    const { session } = pickerSession(await consentAppSignIn(env(), node, 'openid fhirUser patient/*.*'))
    return send(`${node}/auth/patient-search?session=${session}${query ? `&${query}` : ''}`)
  }

  beforeAll(async () => {
    restore = await consentSettings(env(), { exemptClients: [], appClientId: CONSENT_APP.clientId })
    user = await consentAppToken(env(), env().nodes[0], 'openid fhirUser user/*.*')
    const [node] = env().nodes
    const filed = await fhir(env(), node, user.accessToken, `Task?patient=Patient/${C}&code=${ACCESS_REQUEST_TASK.system}|${ACCESS_REQUEST_TASK.code}&status:not=entered-in-error&_count=100`, {
      headers: { 'cache-control': 'no-cache' },
    })
    for (const task of bundleResources(filed.body, isRecord)) {
      const retired = await fhir(env(), node, user.accessToken, `Task/${String(task.id)}`, { method: 'PUT', body: { ...task, status: 'entered-in-error' } })
      if (retired.status !== 200) throw new Error(`retiring an earlier access request answered ${retired.status}`)
    }
  })

  afterAll(async () => {
    await restore()
  })

  it.serial('lists none of Patients B and C to a search that is not a targeted lookup, on every node', async () => {
    for (const node of env().nodes) {
      for (const query of BROWSING) {
        const res = await search(node, query)
        expect([...resourcesNaming(res.body, B), ...resourcesNaming(res.body, C)], `${query} on ${node}`).toEqual([])
      }
    }
  })

  it.serial('finds Patient B by name and birth date, and Patient C by her exact MRN, with only their identifying details, on every node', async () => {
    for (const node of env().nodes) {
      for (const query of [B_LOOKUP, 'family=Berger&birthdate=1995-01-01', 'name:exact=Berger&birthdate=eq1995-01-01']) {
        expectTrimmed(patientOf(await search(node, query), B), `${query} on ${node}`)
      }
      for (const query of [`identifier=${C_MRN.system}|${C_MRN.value}`, `identifier=${C_MRN.value}`]) {
        const found = patientOf(await search(node, query), C)
        expectTrimmed(found, `${query} on ${node}`)
        expect(found?.identifier, `${query} on ${node}`).toEqual([C_MRN])
      }
    }
  })

  it.serial('answers a lookup matching more patients than it may list with none of them, and a hint to narrow it', async () => {
    for (const node of env().nodes) {
      const res = await search(node, 'name=Crowd&birthdate=1970-01-01')
      expect(patientsIn(res).filter((patient) => CROWD.some(({ id }) => id === patient.id)), node).toEqual([])
      expect(bundleResources(res.body, isRecord).some((resource) => resource.resourceType === 'OperationOutcome'), node).toBe(true)
    }
  })

  it.serial('returns Patient A, who consented, in full, on every node', async () => {
    for (const node of env().nodes) {
      const own = patientOf(await search(node, `_id=${A}`), A)
      expect(own, node).toBeDefined()
      expect(own && isSubsetted(own), node).toBe(false)
      expect(own && 'extension' in own, node).toBe(true)
    }
  })

  it.serial('lets no _elements, _summary, _include or _revinclude widen what a lookup returns of Patient B', async () => {
    for (const node of env().nodes) {
      for (const extra of WIDENING) {
        const res = await search(node, `${B_LOOKUP}&${extra}`)
        const found = patientOf(res, B)
        if (found) expectTrimmed(found, `${extra} on ${node}`)
        expect(resourcesNaming(res.body, B).filter((ref) => !ref.startsWith('Patient/')), `${extra} on ${node}`).toEqual([])
      }
      expect((await search(node, `${B_LOOKUP}&_summary=count`)).status, node).toBe(403)
      expect(resourcesNaming((await search(node, `_has:Observation:subject:_id=max-bp-latest&${B_LOOKUP}`)).body, B), node).toEqual([])
    }
  })

  it.serial('reads Patient C by id only once the practitioner asked her for access, and then trimmed', async () => {
    for (const node of env().nodes) {
      expect(patientOf(await fhir(env(), node, user.accessToken, `Patient/${B}`), B), node).toBeUndefined()
    }
    const [n1, n2] = env().nodes
    expect(patientOf(await fhir(env(), n1, user.accessToken, `Patient/${C}`), C)).toBeUndefined()
    expect((await fhir(env(), n1, user.accessToken, 'Task', { body: accessRequest(C) })).status).toBe(201)
    for (const node of [n1, n2]) expectTrimmed(patientOf(await fhir(env(), node, user.accessToken, `Patient/${C}`), C), node)
  })

  it.serial('holds the consent app\'s own picker to the same rules, on every node', async () => {
    for (const node of env().nodes) {
      for (const query of ['', 'name=Berger', '_count=1000']) {
        expect(resourcesNaming((await pickerSearch(node, query)).body, B), `${query} on ${node}`).toEqual([])
      }
      expectTrimmed(patientOf(await pickerSearch(node, B_LOOKUP), B), `picker lookup on ${node}`)
      expectTrimmed(patientOf(await pickerSearch(node, `identifier=${C_MRN.value}`), C), `picker MRN lookup on ${node}`)
      const crowd = await pickerSearch(node, 'name=Crowd&birthdate=1970-01-01')
      expect(patientsIn(crowd).filter((patient) => CROWD.some(({ id }) => id === patient.id)), node).toEqual([])
    }
  })
})
