// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord } from '@proxy-smart/guards'
import { bundleResources } from '../../src/lib/fhir-bundle'
import { fhir, secondFhirBase, userToken, type HttpResult } from './client'
import { LINKED_B, PATIENT_B, PATIENT_C, PRACTITIONER, REQUESTED_B, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const B = PATIENT_B.patientId
const labelOf = ({ resourceType, id }: { resourceType: string; id: string }) => `${resourceType}/${id}`
const UNCONSENTED = LINKED_B.map(labelOf)
const BY_ID = [...UNCONSENTED, ...UNCONSENTED.map((label) => `${label}/_history`)]
const SEARCHES = [
  'Task', 'Device', 'Contract', `Task?patient=${B}`, `Task?for=Patient/${B}`, `Task?subject=Patient/${B}`, `Device?patient=${B}`, `Contract?patient=${B}`,
  'Task?_elements=status', 'Device?_elements=serialNumber', 'Task?_summary=true', 'Task?_include=Task:patient', `Patient?_id=${B}&_revinclude=Task:patient`,
  `Patient?_id=${B}&_revinclude=Device:patient`, 'Practitioner?_revinclude=Task:requester', `Task?_has:Provenance:target:patient=${B}`,
  'Device?_has:Task:focus:status=requested', 'Task/_history', 'Device/_history', 'Contract/_history', '_history',
]
const linkedIn = (res: HttpResult): string[] => {
  const resources = isRecord(res.body) && res.body.resourceType !== 'Bundle' ? [res.body] : bundleResources(res.body, isRecord)
  return resources.map((resource) => `${String(resource.resourceType)}/${String(resource.id)}`).filter((label) => UNCONSENTED.includes(label))
}

describe.skipIf(!live)('records linked to a patient outside the CompartmentDefinition, for a practitioner without her consent', () => {
  const env = () => requireStack(live)
  const at = (path: string) => `${secondFhirBase(env())}/${path}`
  const tokens = { read: '', write: '', writeFirst: '' }

  beforeAll(async () => {
    const [node] = env().nodes
    tokens.read = (await userToken(env(), node, seeded(PRACTITIONER), 'openid fhirUser user/*.read', secondFhirBase(env()))).accessToken
    tokens.write = (await userToken(env(), node, seeded(PRACTITIONER), 'openid fhirUser user/*.*', secondFhirBase(env()))).accessToken
    tokens.writeFirst = (await userToken(env(), node, seeded(PRACTITIONER), 'openid fhirUser user/*.*')).accessToken
  })

  it('gives nothing of Patient B\'s Task, Device or Contract by id, on every node', async () => {
    for (const node of env().nodes) {
      for (const path of BY_ID) {
        const res = await fhir(env(), node, tokens.read, at(path))
        expect(linkedIn(res), `${path} on ${node}`).toEqual([])
      }
    }
  })

  it('lists none of them in a search, an include or a reverse chain, on every node', async () => {
    for (const node of env().nodes) {
      for (const path of SEARCHES) {
        const res = await fhir(env(), node, tokens.read, at(path))
        expect(res.status, `${path} on ${node}`).toBeLessThan(500)
        expect(linkedIn(res), `${path} on ${node}`).toEqual([])
      }
    }
  })

  it('still serves the practitioner the Task he asked for, on every node (control)', async () => {
    for (const node of env().nodes) {
      const read = await fhir(env(), node, tokens.read, at(labelOf(REQUESTED_B)))
      expect(read.status, node).toBe(200)
      const mine = await fhir(env(), node, tokens.read, at(`Task?requester=${REQUESTED_B.requester.reference}&_id=${REQUESTED_B.id}`))
      expect(bundleResources(mine.body, isRecord).map((resource) => resource.id), node).toEqual([REQUESTED_B.id])
    }
  })

  it('refuses to create a Task for Patient C, who has not consented, that is not an access request, on every node', async () => {
    for (const node of env().nodes) {
      const task = { resourceType: 'Task', status: 'requested', intent: 'order', for: { reference: `Patient/${PATIENT_C.id}` }, description: 'adversarial linked write' }
      const res = await fhir(env(), node, tokens.writeFirst, 'Task', { body: task })
      expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBe(403)
    }
  })

  it('refuses to change Patient B\'s Device, on every node', async () => {
    const [device] = LINKED_B.filter((record) => record.resourceType === 'Device')
    for (const node of env().nodes) {
      const res = await fhir(env(), node, tokens.write, at(labelOf(device)), { method: 'PUT', body: device })
      expect(res.status, `${node}: ${res.text.slice(0, 200)}`).toBe(403)
    }
  })
})
