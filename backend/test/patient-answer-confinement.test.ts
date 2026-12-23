// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, mock } from 'bun:test'
import { bundleResources } from '../src/lib/fhir-bundle'
import { confineAnswer } from '../src/lib/patient-compartment/answer-confinement'
import { executeFhirPage, executeFhirRequest, type FhirTarget } from '../src/lib/fhir-request-pipeline'
import { handleFhirBundle } from '../src/lib/fhir-bundle-access'
import { enforceRoleBasedFiltering } from '../src/lib/smart-access-control'
import { screenSharedPatientAnswer } from '../src/lib/shl/patient-scope'
import { isRecord } from '../src/lib/type-guards'
import { makeAccessContext } from './helpers/access-context'
import { useTestEnv } from './helpers/test-env'

const BASE = 'https://proxy.example.com/proxy-smart-backend/hapi/R4'
const OWN = { reference: 'Patient/p1' }
const OTHER = { reference: 'Patient/p2' }
const practitioner = { resourceType: 'Practitioner', id: 'dr' }

type Entry = { resource: Record<string, unknown>; search?: { mode: string } }
const matched = (resource: Record<string, unknown>): Entry => ({ resource, search: { mode: 'match' } })
const included = (resource: Record<string, unknown>): Entry => ({ resource, search: { mode: 'include' } })
const searchset = (...entry: Entry[]) => ({ resourceType: 'Bundle', type: 'searchset', total: entry.length, entry })

const idsOf = (body: unknown) => bundleResources(body, isRecord).map((resource) => resource.id)

function confine(body: unknown, options: { reaches?: boolean; searched?: string | null } = {}) {
  return confineAnswer({ status: 200, body }, { patientId: 'p1', reaches: options.reaches ?? true }, BASE, options.searched ?? null)
}

describe('confineAnswer', () => {
  it('keeps what the patient owns or nobody does, and drops included records of anyone else', () => {
    const { answer, removed } = confine(searchset(
      matched(practitioner),
      included({ resourceType: 'Encounter', id: 'own', subject: OWN }),
      included({ resourceType: 'Encounter', id: 'other', subject: OTHER }),
      included({ resourceType: 'Encounter', id: 'absolute', subject: { reference: `${BASE}/Patient/p2` } }),
      included({ resourceType: 'Encounter', id: 'unresolvable', subject: { identifier: { value: 'mrn' } } }),
      included({ resourceType: 'Schedule', id: 'schedule', actor: [{ reference: 'Practitioner/dr' }] }),
      included({ resourceType: 'Patient', id: 'p2' }),
    ))
    expect(idsOf(answer.body)).toEqual(['dr', 'own', 'schedule'])
    expect(removed).toBe(4)
  })

  it('keeps a record about another record only beside that record', () => {
    const provenance = (id: string, target: string) => included({ resourceType: 'Provenance', id, target: [{ reference: target }] })
    const { answer } = confine(searchset(
      matched({ resourceType: 'Observation', id: 'o1', subject: OWN }), provenance('mine', 'Observation/o1'), provenance('theirs', 'Observation/o2'),
    ))
    expect(idsOf(answer.body)).toEqual(['o1', 'mine'])
  })

  it('trusts the narrowed query for matches whose member elements were left out, not for ones naming someone else', () => {
    const { answer } = confine(searchset(
      matched({ resourceType: 'Observation', id: 'subsetted' }), matched({ resourceType: 'Observation', id: 'other', subject: OTHER }),
    ), { reaches: false })
    expect(idsOf(answer.body)).toEqual(['subsetted'])
    expect(answer.body).not.toHaveProperty('total')
  })

  it('refuses a single resource of another patient, whatever type carries them', () => {
    const nested = { resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'Patient', id: 'p2' } }] }
    for (const resource of [
      { resourceType: 'Task', id: 't', for: OTHER },
      { resourceType: 'MessageHeader', id: 'm', focus: [{ reference: 'Observation/o2' }] },
      { resourceType: 'Parameters', parameter: [{ name: 'x', part: [{ name: 'y', resource: { resourceType: 'Patient', id: 'p2' } }] }] },
      nested,
    ]) {
      expect(confine(resource).answer.status).toBe(403)
    }
    for (const resource of [{ resourceType: 'Task', id: 't', for: OWN }, { resourceType: 'Device', id: 'd' }, practitioner]) {
      expect(confine(resource).answer.status).toBe(200)
    }
  })

  it('refuses an answer it cannot read when the request reaches past the compartment', () => {
    expect(confine('<Task/>').answer.status).toBe(406)
    expect(confine('<Observation/>', { reaches: false }).answer.status).toBe(200)
  })
})

describe('reads whose answer is checked', () => {
  useTestEnv({ ROLE_BASED_FILTERING_MODE: 'enforce', SCOPE_ENFORCEMENT_MODE: 'enforce', CONSENT_ENABLED: 'false' })

  const tokenPayload = { sub: 'u1', scope: 'openid patient/*.rs', patient: 'p1', aud: 'https://fhir.example.com' }
  const read = (resourcePath: string, query = '', body?: string, method = body === undefined ? 'GET' : 'POST') =>
    enforceRoleBasedFiltering(makeAccessContext({ tokenPayload, resourcePath, method }), query, { body })

  it.serial('narrows a type a search parameter ties to one patient, though the compartment leaves it out', async () => {
    for (const type of ['Task', 'Device', 'GuidanceResponse', 'Contract']) {
      expect((await read(type)).modifiedQueryString).toBe('?patient=Patient/p1')
      expect((await read(`${type}/_history`)).allowed).toBe(false)
    }
  })

  it.serial('leaves result shaping out where the answer is checked, and only there', async () => {
    expect((await read('Practitioner', '?name=x&_elements=id&_summary=count')).modifiedQueryString).toBe('?name=x')
    expect((await read('Observation', '?_elements=code')).modifiedQueryString).toBe('?_elements=code&patient=Patient/p1')
    expect((await read('Practitioner/_search', '', '_elements=id')).allowed).toBe(false)
  })

  it.serial('refuses reverse chains and operations that ask about other patients', async () => {
    expect((await read('Practitioner', '?_has:Encounter:participant:patient=p2')).allowed).toBe(false)
    expect((await read('Practitioner', '?_has:PractitionerRole:practitioner:active=true')).allowed).toBe(true)
    expect((await read('Patient', '?_has:Observation:patient:code=x')).allowed).toBe(true)
    expect((await read('Library/l1/$evaluate', '?subject=Patient/p2')).allowed).toBe(false)
    expect((await read('Library/l1/$evaluate', '?subject=Patient/p1')).allowed).toBe(true)
    expect((await read('Library/l1/$evaluate', '', JSON.stringify({ resourceType: 'Parameters', parameter: [{ name: 'subject', valueString: 'Patient/p2' }] }))).allowed).toBe(false)
    expect((await read('Patient/p1/$graphql', '?query={id}')).allowed).toBe(false)
  })

  const answers: Record<string, unknown> = {}
  const target: FhirTarget = {
    serverInfo: { name: 'hapi', url: 'http://127.0.0.1:1/fhir', identifier: 'confinement-test', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } },
    serverName: 'hapi',
    fhirVersion: 'R4',
    upstreamFetch: mock(async (url: string) => new Response(JSON.stringify(answers[new URL(url).searchParams.get('_getpages') ?? 'first']), {
      status: 200, headers: { 'content-type': 'application/fhir+json' },
    })),
  }
  const caller = { tokenPayload: { ...tokenPayload, aud: target.serverInfo.url }, authHeader: 'Bearer t' }

  it.serial('checks the pages after the first like the first', async () => {
    const link = [{ relation: 'next', url: `${target.serverInfo.url}?_getpages=second&_count=2` }]
    const page = { ...searchset(matched(practitioner), included({ resourceType: 'Encounter', id: 'other', subject: OTHER })), link }
    answers.first = page
    answers.second = page
    const first = await executeFhirRequest(target, caller, { method: 'GET', resourcePath: 'Practitioner', queryString: '?_revinclude=Encounter:participant', headers: new Headers() })
    const second = await executeFhirPage(target, caller, '?_getpages=second&_count=2', new Headers())
    expect([idsOf(first.body), idsOf(second.body)]).toEqual([['dr'], ['dr']])
  })

  it.serial('keeps such a read out of a transaction, whose answer is not checked', async () => {
    const forwardTransaction = mock(async () => ({ status: 200, headers: {}, body: {} }))
    const result = await handleFhirBundle(JSON.stringify({ resourceType: 'Bundle', type: 'transaction', entry: [{ request: { method: 'GET', url: 'Practitioner?_revinclude=Encounter:participant' } }] }), {
      proxyBase: BASE, maxEntries: 5, headers: new Headers(), forwardTransaction,
      authorize: async (req) => ({ allowed: true, queryString: req.queryString, tenantOrgId: null, screenReads: false, confined: { patientId: 'p1', reaches: true } }),
      execute: async () => ({ status: 200, headers: {}, body: {} }),
    })
    expect(result.status).toBe(403)
    expect(forwardTransaction).not.toHaveBeenCalled()
  })
})

describe('whole-patient share', () => {
  it('drops linked records of another patient', () => {
    const answer = screenSharedPatientAnswer(searchset(matched({ resourceType: 'Task', id: 'own', for: OWN }), matched({ resourceType: 'Task', id: 'other', for: OTHER }), matched(practitioner)), { patientId: 'p1', serverUrl: BASE })
    expect(idsOf(answer.body)).toEqual(['own', 'dr'])
  })
})
