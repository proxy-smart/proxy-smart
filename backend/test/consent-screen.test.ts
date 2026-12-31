// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { fakeFetch } from './helpers/fake-fetch'
import { enforceOperationConsent, enforceWriteConsent, screenUnconsentedRecords, screensConsent, type ConsentScreenContext } from '../src/lib/consent/consent-screen'
import { consentCache } from '../src/lib/consent/consent-cache'
import { executeFhirRequest, type FhirTarget } from '../src/lib/fhir-request-pipeline'
import { actor, resourceClass } from './helpers/consent-pcf-fixtures'

const UPSTREAM = 'http://fhir.test/fhir'
const PROXY_BASE = 'http://proxy.test/proxy-smart-backend/hapi/R4'
const consentQueries: string[] = []
const originalFetch = globalThis.fetch

function permitFor(client: string) {
  return {
    resourceType: 'Consent',
    id: 'c1',
    status: 'active',
    provision: { type: 'deny' as const, actor: [actor('IRCP', { reference: `Organization/${client}` })], provision: [{ type: 'permit' as const }] },
  }
}

const observation = (patient: string, id = `obs-${patient}`) => ({ resourceType: 'Observation', id, subject: { reference: `Patient/${patient}` } })

function datedPermitFor(client: string) {
  const grant = permitFor(client)
  return { ...grant, id: 'c-dated', provision: { ...grant.provision, provision: [{ type: 'permit' as const, dataPeriod: { start: '2024-01-01' } }] } }
}

const issued = (patient: string, id: string, when: string) => ({ ...observation(patient, id), issued: when })

function allButObservationsFor(client: string) {
  return { ...permitFor(client), id: 'c-typed', provision: { type: 'permit' as const, actor: [actor('IRCP', { reference: `Organization/${client}` })], provision: [{ type: 'deny' as const, class: [resourceClass('Observation')] }] } }
}

function consentsFor(patient: string | null) {
  if (patient === 'Patient/consented') return [{ resource: permitFor('viewer') }]
  if (patient === 'Patient/typed') return [{ resource: allButObservationsFor('viewer') }]
  return patient === 'Patient/dated' ? [{ resource: datedPermitFor('viewer') }] : []
}

function entryIds(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('entry' in body) || !Array.isArray(body.entry)) throw new Error('not a bundle')
  return body.entry.map((e: { resource: { id: string } }) => e.resource.id)
}

function ctx(overrides: Partial<ConsentScreenContext> = {}): ConsentScreenContext {
  return {
    tokenPayload: { sub: 'dr-1', azp: 'viewer', scope: 'openid user/Observation.rs', fhirUser: 'Practitioner/dr-1' },
    serverName: 'hapi',
    serverUrl: UPSTREAM,
    referenceBase: PROXY_BASE,
    authHeader: 'Bearer t',
    resourcePath: 'Observation',
    method: 'GET',
    ...overrides,
  }
}

describe('screenUnconsentedRecords', () => {
  beforeEach(() => {
    process.env.CONSENT_ENABLED = 'true'
    process.env.CONSENT_MODE = 'enforce'
    consentCache.clear()
    consentQueries.length = 0
    globalThis.fetch = fakeFetch((url) => {
      consentQueries.push(url)
      const entry = consentsFor(new URL(url).searchParams.get('patient'))
      return new Response(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry }), {
        status: 200, headers: { 'content-type': 'application/fhir+json' },
      })
    })
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.CONSENT_ENABLED
    delete process.env.CONSENT_MODE
  })

  it('takes records of a patient who has not consented out of a search answer', async () => {
    const answer = {
      status: 200,
      body: { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: observation('consented') }, { resource: observation('other') }] },
    }
    const screened = await screenUnconsentedRecords(ctx(), answer)
    const body = screened.body
    if (typeof body !== 'object' || body === null || !('entry' in body) || !Array.isArray(body.entry)) throw new Error('not a bundle')
    expect(body.entry.map((e: { resource: { id: string } }) => e.resource.id)).toEqual(['obs-consented'])
  })

  it('refuses a write by a caller not confined to one patient into the chart of a patient who has not consented', async () => {
    const write = (method: string, resourcePath: string) => ctx({ method, resourcePath, tokenPayload: { sub: 'dr-1', azp: 'viewer', scope: 'openid user/Observation.cruds', fhirUser: 'Practitioner/dr-1' } })
    for (const [method, path] of [['POST', 'Observation'], ['PUT', 'Observation/o1'], ['PATCH', 'Observation/o1'], ['DELETE', 'Observation/o1']]) {
      expect(await enforceWriteConsent(write(method, path), async () => ['other'])).toMatchObject({ allowed: false, status: 403, error: 'consent_denied' })
      expect(await enforceWriteConsent(write(method, path), async () => ['consented'])).toEqual({ allowed: true })
    }
    expect(await enforceWriteConsent(write('PUT', 'Observation/o1'), async () => null)).toMatchObject({ allowed: false, status: 502 })
    expect(await enforceWriteConsent(write('GET', 'Observation'), async () => ['other'])).toEqual({ allowed: true })
    expect(await enforceWriteConsent(ctx({ method: 'POST', resourcePath: 'Observation', tokenPayload: { sub: 'p', azp: 'viewer', scope: 'openid patient/*.cruds' } }), async () => ['other'])).toEqual({ allowed: true })
  })

  it('decides an operation on one record by the consents of its patients, and refuses unscreenable ones across records', async () => {
    const operation = (method: string, resourcePath: string, scope = 'openid user/*.cruds') => ctx({ method, resourcePath, tokenPayload: { sub: 'dr-1', azp: 'viewer', scope, fhirUser: 'Practitioner/dr-1' } })
    const looked: string[] = []
    const patientsOf = (patients: string[] | null) => async (type: string, id: string) => {
      looked.push(`${type}/${id}`)
      return patients
    }
    for (const [method, path] of [['GET', 'Observation/o1/$diff'], ['GET', 'Observation/o1/$meta'], ['POST', 'Observation/o1/$meta-add'], ['GET', 'Patient/other/$everything']]) {
      expect(await enforceOperationConsent(operation(method, path), patientsOf(['other']))).toMatchObject({ allowed: false, status: 403, error: 'consent_denied' })
      expect(await enforceOperationConsent(operation(method, path), patientsOf(['consented']))).toEqual({ allowed: true })
    }
    expect(looked).toContain('Observation/o1')
    expect(await enforceOperationConsent(operation('GET', 'Observation/o1/$diff'), patientsOf(null))).toMatchObject({ allowed: false, status: 502 })
    for (const path of ['$diff', '$meta', 'Observation/$meta']) {
      expect(await enforceOperationConsent(operation('GET', path), patientsOf([]))).toMatchObject({ allowed: false, status: 403, error: 'consent_denied' })
    }
    for (const path of ['Observation/$lastn', 'Observation/o1', 'Observation', 'ValueSet/$expand', 'Practitioner/p1/$meta']) {
      expect(await enforceOperationConsent(operation('GET', path), patientsOf(['other']))).toEqual({ allowed: true })
    }
    expect(await enforceOperationConsent(operation('GET', 'Observation/o1/$diff', 'openid patient/*.rs'), patientsOf(['other']))).toEqual({ allowed: true })
  })

  it('asks once per patient however many records they have', async () => {
    const answer = {
      status: 200,
      body: { resourceType: 'Bundle', entry: [{ resource: observation('other', 'a') }, { resource: observation('other', 'b') }] },
    }
    await screenUnconsentedRecords(ctx(), answer)
    expect(consentQueries).toHaveLength(1)
  })

  it('refuses a single record of a patient who has not consented', async () => {
    const screened = await screenUnconsentedRecords(ctx({ resourcePath: 'Observation/obs-other' }), { status: 200, body: observation('other') })
    expect(screened.status).toBe(403)
  })

  it('recognises a patient referenced through the proxy base URL', async () => {
    const record = { resourceType: 'Observation', id: 'x', subject: { reference: `${PROXY_BASE}/Patient/other` } }
    expect((await screenUnconsentedRecords(ctx(), { status: 200, body: record })).status).toBe(403)
  })

  it('leaves the patient\'s own record alone', async () => {
    const own = ctx({ tokenPayload: { sub: 'p', azp: 'viewer', scope: 'openid user/Observation.rs', fhirUser: 'Patient/other' } })
    expect((await screenUnconsentedRecords(own, { status: 200, body: observation('other') })).status).toBe(200)
  })

  it('leaves answers alone for a token confined to one patient', async () => {
    const patientToken = ctx({ tokenPayload: { sub: 'p', azp: 'viewer', scope: 'openid patient/Observation.rs', patient: 'other' } })
    expect((await screenUnconsentedRecords(patientToken, { status: 200, body: observation('other') })).status).toBe(200)
    expect(consentQueries).toHaveLength(0)
  })

  it('leaves the answer to a write alone', async () => {
    const write = ctx({ method: 'POST' })
    expect((await screenUnconsentedRecords(write, { status: 201, body: observation('other') })).status).toBe(201)
  })

  it('only reports in audit-only mode', async () => {
    process.env.CONSENT_MODE = 'audit-only'
    expect((await screenUnconsentedRecords(ctx(), { status: 200, body: observation('other') })).status).toBe(200)
  })

  it('keeps only the records a dated consent covers', async () => {
    const answer = {
      status: 200,
      body: { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: issued('dated', 'recent', '2024-06-01T10:00:00Z') }, { resource: issued('dated', 'old', '2019-06-01T10:00:00Z') }, { resource: observation('dated', 'undated') }] },
    }
    expect(entryIds((await screenUnconsentedRecords(ctx(), answer)).body)).toEqual(['recent'])
    expect((await screenUnconsentedRecords(ctx(), { status: 200, body: issued('dated', 'old', '2019-06-01') })).status).toBe(403)
  })

  it('takes the types a consent excludes out of an answer of several types', async () => {
    const condition = { resourceType: 'Condition', id: 'cond-typed', subject: { reference: 'Patient/typed' } }
    const answer = { status: 200, body: { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: observation('typed') }, { resource: condition }] } }
    for (const request of [{ resourcePath: 'Patient/typed/$everything' }, { resourcePath: 'Patient', paramNames: ['_id', '_revinclude'] }]) {
      expect(entryIds((await screenUnconsentedRecords(ctx({ ...request, screenConsent: true }), answer)).body)).toEqual(['cond-typed'])
    }
  })

  it('screens a token confined to one patient when the consent decides record by record', async () => {
    const patientToken = ctx({ tokenPayload: { sub: 'p', azp: 'viewer', scope: 'openid patient/Observation.rs', patient: 'dated' }, screenConsent: true })
    expect((await screenUnconsentedRecords(patientToken, { status: 200, body: issued('dated', 'old', '2019-06-01') })).status).toBe(403)
    expect((await screenUnconsentedRecords(patientToken, { status: 200, body: issued('dated', 'recent', '2024-06-01') })).status).toBe(200)
  })

  it('refuses a write that only a dated consent would cover', async () => {
    const writer = ctx({ method: 'POST', tokenPayload: { sub: 'dr-1', azp: 'viewer', scope: 'openid user/Observation.cruds', fhirUser: 'Practitioner/dr-1' } })
    expect(await enforceWriteConsent(writer, async () => ['dated'])).toMatchObject({ allowed: false, status: 403 })
  })

  it('leaves an exempt client alone', async () => {
    process.env.CONSENT_EXEMPT_CLIENTS = 'viewer'
    try {
      expect((await screenUnconsentedRecords(ctx(), { status: 200, body: observation('other') })).status).toBe(200)
    } finally {
      delete process.env.CONSENT_EXEMPT_CLIENTS
    }
  })
})

describe('screensConsent', () => {
  it('applies to user, system and agent grants, not to patient grants', () => {
    expect(screensConsent({ scope: 'user/*.rs' })).toBe(true)
    expect(screensConsent({ scope: 'system/Observation.rs' })).toBe(true)
    expect(screensConsent({ scope: 'agent/*.rs' })).toBe(true)
    expect(screensConsent({ scope: 'openid patient/*.rs' })).toBe(false)
  })
})

describe('consent screening through the pipeline', () => {
  const target: FhirTarget = {
    serverInfo: { name: 'hapi', url: UPSTREAM, identifier: 'consent-screen', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } },
    serverName: 'hapi',
    fhirVersion: 'R4',
    upstreamFetch: async (url: string) => new Response(JSON.stringify(
      url.includes('/Observation') ? { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: observation('consented') }, { resource: observation('other') }] } : {},
    ), { status: 200, headers: { 'content-type': 'application/fhir+json' } }),
  }
  const practitioner = { tokenPayload: { sub: 'viewer', scope: 'openid user/Observation.rs', fhirUser: 'Practitioner/dr-1', aud: UPSTREAM }, authHeader: 'Bearer t' }

  beforeEach(() => {
    process.env.CONSENT_ENABLED = 'true'
    process.env.CONSENT_MODE = 'enforce'
    consentCache.clear()
    globalThis.fetch = fakeFetch((url) => {
      const entry = consentsFor(new URL(url).searchParams.get('patient'))
      return new Response(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry }), { status: 200, headers: { 'content-type': 'application/fhir+json' } })
    })
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.CONSENT_ENABLED
    delete process.env.CONSENT_MODE
  })

  it.serial('returns a practitioner search only for patients who consented', async () => {
    const result = await executeFhirRequest(target, practitioner, {
      method: 'GET', resourcePath: 'Observation', queryString: '?patient=Patient/other', headers: new Headers(),
    })
    expect(result.status).toBe(200)
    expect(entryIds(result.body)).toEqual(['obs-consented'])
  })

  it.serial('lets a dated consent through to the search and screens its answer per record', async () => {
    const dated: FhirTarget = { ...target, upstreamFetch: async () => new Response(JSON.stringify({
      resourceType: 'Bundle', type: 'searchset', entry: [{ resource: issued('dated', 'recent', '2024-06-01') }, { resource: issued('dated', 'old', '2019-06-01') }],
    }), { status: 200, headers: { 'content-type': 'application/fhir+json' } }) }
    const app = { tokenPayload: { sub: 'viewer', scope: 'openid patient/Observation.rs', patient: 'dated', fhirUser: 'Practitioner/dr-1', aud: UPSTREAM }, authHeader: 'Bearer t' }
    const result = await executeFhirRequest(dated, app, { method: 'GET', resourcePath: 'Observation', queryString: '?patient=Patient/dated', headers: new Headers() })
    expect(result.status).toBe(200)
    expect(entryIds(result.body)).toEqual(['recent'])
  })

  describe('$everything', () => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/fhir+json' } })
    const bundle = (...resources: unknown[]) => ({ resourceType: 'Bundle', type: 'searchset', entry: resources.map((resource) => ({ resource })) })
    const reader = { ...practitioner, tokenPayload: { ...practitioner.tokenPayload, scope: 'openid user/*.cruds' } }
    const everythingOf = (patient: string, stored: () => Promise<Response>, answer: () => Promise<Response>) => {
      const serving: FhirTarget = { ...target, upstreamFetch: async (url: string) => {
        if (url.includes('$everything')) return answer()
        return url.includes('/Patient?_id=') ? stored() : json({})
      } }
      return executeFhirRequest(serving, reader, { method: 'GET', resourcePath: `Patient/${patient}/$everything`, queryString: '', headers: new Headers() })
    }

    it.serial('is fetched while the patient lookup is still open', async () => {
      const asked = Promise.withResolvers<void>()
      const result = await everythingOf('consented', async () => {
        await asked.promise
        return json(bundle({ resourceType: 'Patient', id: 'consented' }))
      }, async () => {
        asked.resolve()
        return json(bundle(observation('consented')))
      })
      expect(result.status).toBe(200)
      expect(entryIds(result.body)).toEqual(['obs-consented'])
    }, 2000)

    it.serial('answers a refusal alone when a patient linked to the record has not consented, whatever the server answered', async () => {
      const linked = { resourceType: 'Patient', id: 'consented', link: [{ type: 'seealso', other: { reference: 'Patient/other' } }] }
      for (const answer of [async () => json(bundle(observation('consented'))), async () => { throw new Error('upstream down') }, () => new Promise<Response>(() => undefined)]) {
        const result = await everythingOf('consented', async () => json(bundle(linked)), answer)
        expect(result.status).toBe(403)
        expect(JSON.stringify(result.body)).not.toContain('obs-consented')
      }
    }, 2000)

    it.serial('is refused when the patient lookup fails', async () => {
      const result = await everythingOf('consented', async () => json({}, 400), async () => json(bundle(observation('consented'))))
      expect(result.status).toBe(502)
      expect(JSON.stringify(result.body)).not.toContain('obs-consented')
    })
  })

  it.serial('refuses a practitioner write into the chart of a patient who has not consented, without forwarding it', async () => {
    const forwarded: string[] = []
    const writer = { ...practitioner, tokenPayload: { ...practitioner.tokenPayload, scope: 'openid user/Observation.cruds' } }
    const writing: FhirTarget = { ...target, upstreamFetch: async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') forwarded.push(url)
      return new Response('{}', { status: 201, headers: { 'content-type': 'application/fhir+json' } })
    } }
    const write = (patient: string) => executeFhirRequest(writing, writer, {
      method: 'POST', resourcePath: 'Observation', queryString: '', headers: new Headers(), body: JSON.stringify(observation(patient)),
    })
    const refused = await write('other')
    expect(refused.status).toBe(403)
    expect(forwarded).toEqual([])
    expect((await write('consented')).status).toBe(201)
    expect(forwarded.length).toBe(1)
  })
})
