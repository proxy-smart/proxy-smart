// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { randomUUID } from 'crypto'
import { consentCache } from '../src/lib/consent/consent-cache'
import { executeFhirRequest, type FhirTarget } from '../src/lib/fhir-request-pipeline'
import { clearRelations } from '../src/lib/related-person'
import { tokenContextStore } from '../src/lib/token-context-store'
import { actor } from './helpers/consent-pcf-fixtures'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'

const UPSTREAM = 'http://relatives.test/fhir'
type Res = Record<string, unknown>

const ENV = ['ROLE_BASED_FILTERING_MODE', 'CONSENT_ENABLED', 'CONSENT_MODE'] as const
const before = ENV.map((name) => [name, process.env[name]] as const)
const realFetch = globalThis.fetch

const relative = (change: Res = {}): Res => ({ resourceType: 'RelatedPerson', id: 'r1', active: true, patient: { reference: 'Patient/p1' }, ...change })
const note = (patient: string): Res => ({ resourceType: 'Condition', id: `c-${patient}`, meta: { versionId: '1' }, subject: { reference: `Patient/${patient}` }, code: { text: 'Headache' } })
const shareWith = (reference: string): Res => ({
  resourceType: 'Consent', id: 'share', status: 'active', patient: { reference: 'Patient/p1' },
  provision: { type: 'deny', actor: [actor('IRCP', { reference })], provision: [{ type: 'permit' }] },
})

interface World { relation?: Res | null; consents?: Res[]; relationStatus?: number }

function upstream({ relation = relative(), relationStatus = 200 }: World) {
  const sent: { method: string; path: string; body: string }[] = []
  const bundle = (resources: Res[]) => jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry: resources.map((resource) => ({ resource })) })
  const target: FhirTarget = {
    serverInfo: { name: 'hapi', url: UPSTREAM, identifier: 'relatives', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } },
    serverName: 'hapi',
    fhirVersion: 'R4',
    upstreamFetch: async (url, init) => {
      const path = url.slice(UPSTREAM.length + 1)
      const method = init?.method ?? 'GET'
      if (method !== 'GET') {
        sent.push({ method, path, body: String(init?.body ?? '') })
        return jsonResponse({ ...note('p1'), id: 'new' }, 201)
      }
      if (path.startsWith('RelatedPerson?_id=r1')) return relationStatus === 200 ? bundle(relation ? [relation] : []) : jsonResponse({}, relationStatus)
      const read = /^Condition\/c-(\w+)/.exec(path) ?? /^Condition\?_id=c-(\w+)/.exec(path)
      if (read?.[1]) return path.includes('?') ? bundle([note(read[1])]) : jsonResponse(note(read[1]))
      if (path.startsWith('Condition')) return bundle([note(path.includes('p1') ? 'p1' : 'carer')])
      return bundle([])
    },
  }
  return { target, sent }
}

/** A carer whose account is a Person, signed in as the relative of `patient`. */
async function signedInAs(fhirUser: string, patient: string | undefined, scope = 'openid fhirUser patient/*.cruds') {
  const jti = randomUUID()
  await tokenContextStore.set(jti, { fhirUser: `${UPSTREAM}/${fhirUser}`, ...(patient && { patient }) })
  return { sub: 'carer', jti, scope, fhirUser: 'Person/carer', aud: UPSTREAM }
}

async function send(world: World, tokenPayload: Res, method: string, resourcePath: string, body?: unknown) {
  globalThis.fetch = fakeFetch((url) => {
    if (url.includes('/metadata')) return jsonResponse({ resourceType: 'CapabilityStatement', rest: [{ mode: 'server', resource: [] }] })
    const consents = url.includes('/Consent?') ? world.consents ?? [] : []
    return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry: consents.map((resource) => ({ resource })) })
  })
  const { target, sent } = upstream(world)
  const [path = '', query] = resourcePath.split('?')
  const result = await executeFhirRequest(target, { tokenPayload, authHeader: 'Bearer t' }, {
    method, resourcePath: path, queryString: query ? `?${query}` : '',
    headers: new Headers({ 'content-type': 'application/fhir+json' }),
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  return { status: result.status, body: result.body, sent }
}

describe('someone signed in to act for a relative', () => {
  beforeEach(() => {
    process.env.ROLE_BASED_FILTERING_MODE = 'enforce'
    process.env.CONSENT_ENABLED = 'false'
    process.env.CONSENT_MODE = 'enforce'
    clearRelations()
    consentCache.clear()
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it.serial.each([
    ['a patient grant', 'openid fhirUser patient/*.cruds'],
    ['a user grant', 'openid fhirUser user/*.cruds'],
  ])('reads the record of that patient and nobody else, under %s', async (_label, scope) => {
    const token = await signedInAs('RelatedPerson/r1', 'p1', scope)
    expect((await send({}, token, 'GET', 'Condition/c-p1')).status).toBe(200)
    expect((await send({}, token, 'GET', 'Condition/c-other')).status).not.toBe(200)
    expect((await send({}, token, 'GET', 'Condition/c-carer')).status).not.toBe(200)
  })

  it.serial.each([
    ['is no longer active', { relation: relative({ active: false }) }, 403],
    ['is past its period', { relation: relative({ period: { end: '2020-01-01' } }) }, 403],
    ['names another patient', { relation: relative({ patient: { reference: 'Patient/p2' } }) }, 403],
    ['names a patient on another server', { relation: relative({ patient: { reference: 'https://elsewhere.test/fhir/Patient/p1' } }) }, 403],
    ['is gone', { relation: null }, 403],
    ['cannot be read', { relationStatus: 400 }, 502],
  ])('is refused when the relation %s', async (_label, world, status) => {
    const res = await send(world, await signedInAs('RelatedPerson/r1', 'p1'), 'GET', 'Condition/c-p1')
    expect(res.status).toBe(status)
  })

  it.serial('does not keep a failed read of the relation', async () => {
    const token = await signedInAs('RelatedPerson/r1', 'p1')
    expect((await send({ relationStatus: 400 }, token, 'GET', 'Condition/c-p1')).status).toBe(502)
    await Bun.sleep(2)
    expect((await send({}, token, 'GET', 'Condition/c-p1')).status).toBe(200)
  })

  it.serial.each([
    ['PUT', 'RelatedPerson/r1', relative({ period: { end: '2099-01-01' } })],
    ['POST', 'RelatedPerson', relative({ id: undefined })],
    ['DELETE', 'Consent/share', undefined],
    ['POST', 'Consent', shareWith('RelatedPerson/r1')],
    ['POST', 'Person', { resourceType: 'Person', link: [{ target: { reference: 'Patient/p1' } }] }],
  ])('cannot change who has access: %s %s', async (method, path, body) => {
    const res = await send({}, await signedInAs('RelatedPerson/r1', 'p1'), method, path, body)
    expect(res.status).toBe(403)
    expect(res.sent).toEqual([])
  })

  it.serial('adds a record to the patient\'s chart that names the relative as who added it', async () => {
    const res = await send({}, await signedInAs('RelatedPerson/r1', 'p1'), 'POST', 'Condition', { ...note('p1'), id: undefined, meta: undefined })
    expect(res.status).toBe(201)
    const provenance = res.sent.find(({ path }) => path === 'Provenance')
    expect(JSON.parse(provenance?.body ?? '{}')).toMatchObject({ agent: [{ who: { reference: 'RelatedPerson/r1' } }] })
  })

  it.serial('needs the patient\'s consent, which may name them as the relative', async () => {
    process.env.CONSENT_ENABLED = 'true'
    const read = async (consents: Res[]) => {
      consentCache.clear()
      return (await send({ consents }, await signedInAs('RelatedPerson/r1', 'p1'), 'GET', 'Condition/c-p1')).status
    }
    expect(await read([])).toBe(403)
    expect(await read([shareWith('RelatedPerson/r1')])).toBe(200)
    expect(await read([shareWith('RelatedPerson/someone-else')])).toBe(403)
  })

  it.serial('reads nothing with a patient grant that opened no record, as its consent was never asked', async () => {
    process.env.CONSENT_ENABLED = 'true'
    const token = await signedInAs('RelatedPerson/r1', undefined)
    expect((await send({}, token, 'GET', 'Condition/c-p1')).status).toBe(403)
  })

  it.serial('has the answer to a user grant that opened no record screened by consent', async () => {
    process.env.CONSENT_ENABLED = 'true'
    const read = async (consents: Res[]) => {
      consentCache.clear()
      return (await send({ consents }, await signedInAs('RelatedPerson/r1', undefined, 'openid fhirUser user/*.cruds'), 'GET', 'Condition/c-p1')).status
    }
    expect(await read([])).toBe(403)
    expect(await read([shareWith('RelatedPerson/r1')])).toBe(200)
  })

  it.serial('acts as themself when they signed in as themself', async () => {
    const res = await send({ relation: null }, await signedInAs('Patient/carer', 'carer'), 'GET', 'Condition/c-carer')
    expect(res.status).toBe(200)
  })
})
