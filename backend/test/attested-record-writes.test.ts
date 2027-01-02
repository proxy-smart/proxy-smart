// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { ADDED_BY_POLICY, addedByProvenance } from '../src/lib/fhir-authorship'
import { authorizeFhirRequest, executeFhirRequest, type FhirTarget } from '../src/lib/fhir-request-pipeline'
import { ORIGINAL_SNAPSHOT_URL } from '../src/lib/record-attestation/pending-edit'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'

const UPSTREAM = 'http://attested.test/fhir'
const MODE = 'ROLE_BASED_FILTERING_MODE'
type Res = Record<string, unknown>

const verification = (code: string) => ({ verificationStatus: { coding: [{ code }] } })
const diagnosis: Res = {
  resourceType: 'Condition', id: 'c1', meta: { versionId: '1' }, subject: { reference: 'Patient/p1' },
  recorder: { reference: 'Practitioner/dr1' }, code: { text: 'Asthma' }, ...verification('confirmed'),
}
const ownNote: Res = { resourceType: 'Condition', id: 'c1', meta: { versionId: '1' }, subject: { reference: 'Patient/p1' }, code: { text: 'Headache' } }

const holding = (original: Res, change: Res = {}): Res => ({
  ...original, ...verification('provisional'), code: { text: 'Mild asthma' }, ...change,
  extension: [{ url: ORIGINAL_SNAPSHOT_URL, valueString: JSON.stringify(original) }],
})

const PATIENT = { sub: 'u1', scope: 'openid fhirUser patient/*.cruds', patient: 'p1', fhirUser: 'Patient/p1' }
const CLINICIAN = { sub: 'u2', scope: 'openid fhirUser user/*.cruds', fhirUser: 'Practitioner/dr2' }
const SERVICE = { sub: 'svc', scope: 'system/*.cruds' }

interface Stored { versions: Res[]; provenance?: Res[]; failing?: string }

function upstream({ versions, provenance = [], failing }: Stored) {
  const sent: string[] = []
  const bundle = (resources: Res[]) => jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry: resources.map((resource) => ({ resource })) })
  const target: FhirTarget = {
    serverInfo: { name: 'hapi', url: UPSTREAM, identifier: 'attested', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } },
    serverName: 'hapi',
    fhirVersion: 'R4',
    upstreamFetch: async (url, init) => {
      const path = url.slice(UPSTREAM.length + 1)
      const method = init?.method ?? 'GET'
      if (method !== 'GET') {
        sent.push(`${method} ${path}`)
        return jsonResponse({ resourceType: 'OperationOutcome' })
      }
      if (failing && path.startsWith(failing)) return jsonResponse({}, 400)
      if (path.startsWith('Provenance?')) return bundle(provenance)
      if (path.startsWith('Provenance/')) return jsonResponse(provenance[0])
      if (path.startsWith('Condition?_id=c1')) return bundle(versions.slice(0, 1))
      if (path.startsWith('Condition/c1/_history')) return bundle(versions)
      if (path.startsWith('Condition/c1')) return jsonResponse(versions[0])
      return bundle([])
    },
  }
  return { target, sent }
}

async function send(stored: Stored, tokenPayload: Res, method: string, resourcePath: string, body?: unknown) {
  const { target, sent } = upstream(stored)
  const result = await executeFhirRequest(target, { tokenPayload: { ...tokenPayload, aud: UPSTREAM }, authHeader: 'Bearer t' }, {
    method, resourcePath, queryString: '',
    headers: new Headers({ 'content-type': method === 'PATCH' ? 'application/json-patch+json' : 'application/fhir+json' }),
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  return { status: result.status, body: result.body, sent }
}

describe('changing a record a clinician attested', () => {
  const realFetch = globalThis.fetch
  const before = { mode: process.env[MODE], consent: process.env.CONSENT_ENABLED }
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  beforeEach(() => {
    process.env[MODE] = 'enforce'
    process.env.CONSENT_ENABLED = 'false'
    globalThis.fetch = fakeFetch((url) => jsonResponse(url.includes('/metadata')
      ? { resourceType: 'CapabilityStatement', rest: [{ mode: 'server', resource: [] }] }
      : { resourceType: 'Bundle', type: 'searchset' }))
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    restore(MODE, before.mode)
    restore('CONSENT_ENABLED', before.consent)
  })

  it.serial.each([
    ['DELETE', 'Condition/c1', undefined],
    ['PUT', 'Condition/c1', { ...diagnosis, code: { text: 'Nothing' } }],
    ['PATCH', 'Condition/c1', [{ op: 'replace', path: '/code/text', value: 'Nothing' }]],
    ['POST', 'Condition/c1/$meta-delete', { resourceType: 'Parameters', parameter: [{ name: 'meta', valueMeta: { tag: [{ code: 'confirmed' }] } }] }],
  ])('refuses a patient %s %s and sends nothing upstream', async (method, path, body) => {
    const res = await send({ versions: [diagnosis] }, PATIENT, method, path, body)
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ error: 'record_attested' })
    expect(res.sent).toEqual([])
  })

  it.serial.each([
    ['a clinician', CLINICIAN],
    ['a backend service', SERVICE],
  ])('leaves %s alone', async (_label, token) => {
    const res = await send({ versions: [diagnosis] }, token, 'DELETE', 'Condition/c1')
    expect(res.sent).toEqual(['DELETE Condition/c1'])
  })

  it.serial('lets a patient change and delete a record no clinician stands behind, also their own that names one', async () => {
    const provenance = [{ ...(await addedByProvenance({ type: 'Condition', id: 'c1', version: '1', chart: 'Patient/p1' }, 'Patient/p1')), id: 'pr1' }]
    const naming = { ...ownNote, recorder: { reference: 'Practitioner/dr1' } }
    for (const stored of [{ versions: [ownNote] }, { versions: [ownNote], provenance }, { versions: [naming], provenance }]) {
      expect((await send(stored, PATIENT, 'DELETE', 'Condition/c1')).sent).toEqual(['DELETE Condition/c1'])
      expect((await send(stored, PATIENT, 'PUT', 'Condition/c1', { ...ownNote, code: { text: 'Migraine' } })).sent).toEqual(['PUT Condition/c1'])
    }
  })

  it.serial('protects a patient\'s own record once a clinician confirmed or signed it', async () => {
    const provenance = [{ ...(await addedByProvenance({ type: 'Condition', id: 'c1', version: '1', chart: 'Patient/p1' }, 'Patient/p1')), id: 'pr1' }]
    const confirmed = { ...ownNote, ...verification('confirmed'), meta: { versionId: '2' } }
    const signed = { ...ownNote, recorder: { reference: 'Practitioner/dr1' }, meta: { versionId: '2' } }
    for (const later of [confirmed, signed]) {
      expect((await send({ versions: [later, ownNote], provenance }, PATIENT, 'DELETE', 'Condition/c1')).status).toBe(403)
    }
  })

  it.serial('admits an unverified edit that carries the original, a further edit of it, and taking it back', async () => {
    const pending = holding(diagnosis)
    const stored = [{ ...pending, meta: { versionId: '2' } }, diagnosis]
    expect((await send({ versions: [diagnosis] }, PATIENT, 'PUT', 'Condition/c1', pending)).sent).toEqual(['PUT Condition/c1'])
    expect((await send({ versions: stored }, PATIENT, 'PUT', 'Condition/c1', holding(diagnosis, { code: { text: 'No asthma' } }))).sent).toEqual(['PUT Condition/c1'])
    expect((await send({ versions: stored }, PATIENT, 'PUT', 'Condition/c1', diagnosis)).sent).toEqual(['PUT Condition/c1'])
  })

  it.serial.each([
    ['misstates the original', holding({ ...diagnosis, code: { text: 'Nothing' } })],
    ['stays marked verified', holding(diagnosis, verification('confirmed'))],
    ['credits someone else', holding(diagnosis, { recorder: { reference: 'Patient/p1' } })],
    ['carries no original', { ...holding(diagnosis), extension: [] }],
  ])('refuses an edit that %s', async (_label, body) => {
    const res = await send({ versions: [diagnosis] }, PATIENT, 'PUT', 'Condition/c1', body)
    expect(res.status).toBe(403)
    expect(res.sent).toEqual([])
  })

  it.serial('keeps the Provenance that says who added or attested a record from being changed or deleted', async () => {
    const attesting = { resourceType: 'Provenance', id: 'pr1', target: [{ reference: 'Condition/c1' }, { reference: 'Patient/p1' }], agent: [{ who: { reference: 'Practitioner/dr1' } }] }
    const added = { ...attesting, policy: [ADDED_BY_POLICY], agent: [{ who: { reference: 'Patient/p1' } }] }
    for (const provenance of [attesting, added]) {
      const res = await send({ versions: [ownNote], provenance: [provenance] }, PATIENT, 'DELETE', 'Provenance/pr1')
      expect(res.status).toBe(403)
      expect(res.sent).toEqual([])
    }
  })

  it.serial('answers 502 when who attested the record cannot be read', async () => {
    const res = await send({ versions: [diagnosis], failing: 'Provenance?target=' }, PATIENT, 'DELETE', 'Condition/c1')
    expect(res.status).toBe(502)
    expect(res.sent).toEqual([])
  })

  it.serial('decides the same for an entry of a transaction', async () => {
    const { target } = upstream({ versions: [diagnosis] })
    const decision = await authorizeFhirRequest(target, { tokenPayload: { ...PATIENT, aud: UPSTREAM }, authHeader: 'Bearer t' }, {
      method: 'DELETE', resourcePath: 'Condition/c1', queryString: '', headers: new Headers(),
    })
    expect(decision).toMatchObject({ allowed: false, status: 403 })
  })

  it.serial('only logs the change under audit-only', async () => {
    process.env[MODE] = 'audit-only'
    expect((await send({ versions: [diagnosis] }, PATIENT, 'DELETE', 'Condition/c1')).sent).toEqual(['DELETE Condition/c1'])
  })
})
