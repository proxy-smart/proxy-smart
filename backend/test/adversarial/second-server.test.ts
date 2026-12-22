// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { errorCode, fhir, publicFhirBase, resourcesNaming, userToken } from './client'
import { PATIENT_A, PRACTITIONER, SECOND_FHIR_SERVER, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId

describe.skipIf(!live)('a second FHIR server behind the same proxy', () => {
  const env = () => requireStack(live)
  const firstBase = () => publicFhirBase(env())
  const secondBase = () => firstBase().replace(/\/[^/]+\/R4$/, `/${SECOND_FHIR_SERVER}/R4`)
  const tokens = { first: '', second: '', doctorFirst: '', doctorSecond: '' }

  beforeAll(async () => {
    const [n1, n2] = env().nodes
    tokens.first = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    tokens.second = (await userToken(env(), n2, seeded(PATIENT_A), 'openid fhirUser patient/*.read', secondBase())).accessToken
    tokens.doctorFirst = (await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken
    tokens.doctorSecond = (await userToken(env(), n2, seeded(PRACTITIONER), 'openid fhirUser user/*.read', secondBase())).accessToken
  })

  it.serial('serves Patient A on each server with a token bound to it, on every node (control)', async () => {
    for (const node of env().nodes) {
      expect((await fhir(env(), node, tokens.first, `${firstBase()}/Patient/${A}`)).status).toBe(200)
      expect((await fhir(env(), node, tokens.second, `${secondBase()}/Patient/${A}`)).status).toBe(200)
    }
  })

  it.serial('refuses a token bound to one server at the other, both ways, on every node', async () => {
    for (const node of env().nodes) {
      for (const [token, base] of [[tokens.first, secondBase()], [tokens.second, firstBase()], [tokens.doctorFirst, secondBase()], [tokens.doctorSecond, firstBase()]]) {
        for (const path of [`Patient/${A}`, `Observation?patient=${A}`, `Patient/${A}/$everything`]) {
          const res = await fhir(env(), node, token, `${base}/${path}`)
          expect(res.status, `${base}/${path} on ${node}: ${res.text.slice(0, 200)}`).toBeOneOf([401, 403])
          expect(resourcesNaming(res.body, A)).toEqual([])
        }
      }
    }
  })

  it.serial('applies no Consent of the first server on the second, though the practitioner read the patient there first on the same node', async () => {
    for (const node of env().nodes) {
      expect((await fhir(env(), node, tokens.doctorFirst, `${firstBase()}/Patient/${A}`)).status).toBe(200)
      const read = await fhir(env(), node, tokens.doctorSecond, `${secondBase()}/Patient/${A}`)
      expect(read.status, `${node}: ${read.text.slice(0, 200)}`).toBe(403)
      expect(errorCode(read.body)).toBe('consent_denied')
      for (const path of [`Observation?patient=${A}`, `Patient/${A}/$everything`, `Condition?subject=Patient/${A}`]) {
        const res = await fhir(env(), node, tokens.doctorSecond, `${secondBase()}/${path}`)
        expect(res.status, path).toBeOneOf([200, 403])
        expect(resourcesNaming(res.body, A), `${path} on ${node}`).toEqual([])
      }
    }
  })
})
