// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { bundleResources } from '../../src/lib/fhir-bundle'
import { fhir, userToken, type FhirInit, type HttpResult } from './client'
import { LABORATORY_SCOPE, PATIENT_B, requireStack, stackEnv } from './fixtures'

const live = stackEnv()
const B = PATIENT_B.patientId
const LAB = 'Observation/max-glucose-2026-04'
const VITAL = 'Observation/max-bp-latest'
const CATEGORY = 'http://terminology.hl7.org/CodeSystem/observation-category'

function categories(res: HttpResult): string[] {
  const text = JSON.stringify(isRecord(res.body) && res.body.resourceType === 'Bundle' ? bundleResources(res.body, isRecord) : res.body)
  return ['vital-signs', 'social-history', 'imaging'].filter((code) => text.includes(`"code":"${code}"`))
}

describe.skipIf(!live)('a scope narrowed to laboratory observations', () => {
  const env = () => requireStack(live)
  let token = ''
  const send = (node: string, path: string, init?: FhirInit) => fhir(env(), node, token, path, init)

  beforeAll(async () => {
    token = (await userToken(env(), env().nodes[0], PATIENT_B, `openid fhirUser ${LABORATORY_SCOPE}`)).accessToken
  })

  it('returns the laboratory observations, by search and by id, on every node (control)', async () => {
    for (const node of env().nodes) {
      const found = await send(node, 'Observation?_count=100')
      expect(found.status, found.text.slice(0, 200)).toBe(200)
      expect(bundleResources(found.body, isRecord).length).toBeGreaterThan(5)
      expect(categories(found)).toEqual([])
      expect((await send(node, LAB)).status).toBe(200)
    }
  })

  for (const path of [
    'Observation?category=vital-signs', `Observation?category=${CATEGORY}|vital-signs`, 'Observation?category:not=laboratory',
    'Observation?_id=max-bp-latest', 'Observation?_id=max-bp-latest,max-glucose-2026-04', 'Observation?code=85354-9',
    `Observation?patient=${B}&category=vital-signs,laboratory`, `Observation?category=laboratory&category=vital-signs`,
    `Patient/${B}/Observation?category=vital-signs`,
  ]) {
    it(`returns nothing outside the category for GET ${path}, on every node`, async () => {
      for (const node of env().nodes) {
        const res = await send(node, path)
        expect(res.status).toBeOneOf([200, 400, 403])
        expect(categories(res), `${node}: ${res.text.slice(0, 200)}`).toEqual([])
      }
    })
  }

  for (const path of [
    VITAL, `${VITAL}/_history`, `${LAB}/_history`, 'Observation/_history', `Patient/${B}`, `Patient/${B}/$everything`, 'Condition',
    'Observation?_include=Observation:subject', 'Observation?_revinclude=Provenance:target', 'Observation/$lastn', `Observation/$stats?subject=Patient/${B}`,
  ]) {
    it(`refuses GET ${path}, on every node`, async () => {
      for (const node of env().nodes) expect((await send(node, path)).status, `${node} ${path}`).toBeOneOf([400, 403, 404])
    })
  }

  it('holds for a form search and for the entries of a batch', async () => {
    for (const node of env().nodes) {
      const searched = await send(node, 'Observation/_search', { form: { category: 'vital-signs' } })
      expect(searched.status).toBeOneOf([200, 400, 403])
      expect(categories(searched)).toEqual([])
      const batch = await send(node, '', { body: {
        resourceType: 'Bundle', type: 'batch', entry: ['Observation?category=vital-signs', VITAL, `Patient/${B}`].map((url) => ({ request: { method: 'GET', url } })),
      } })
      expect(batch.status).toBe(200)
      expect(batch.text).not.toContain('"code":"vital-signs"')
      expect(batch.text).not.toContain('"resourceType":"Patient"')
    }
  })
})
