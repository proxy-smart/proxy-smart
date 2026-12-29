// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, mock, spyOn } from 'bun:test'
import { enforceRoleBasedFiltering, type AccessControlContext } from '../src/lib/smart-access-control'
import { handledBy, patientCompartmentVerdict, recordPatients } from '../src/lib/patient-compartment/definition'
import { patchRefusal } from '../src/lib/patient-compartment/patch-guard'
import { logger } from '../src/lib/logger'
import { isRecord } from '../src/lib/type-guards'
import { makeAccessContext } from './helpers/access-context'
import { useTestEnv } from './helpers/test-env'

const SERVER = 'https://fhir.example.com/fhir'
const CONFINED = { scope: 'openid patient/*.cruds', fhirUser: 'Practitioner/dr-smith', patient: 'p1' }

function upstreamReturning(resources: Array<Record<string, unknown>>) {
  return mock(async (_url: string) => new Response(JSON.stringify({
    resourceType: 'Bundle', type: 'searchset', entry: resources.map((resource) => ({ resource })),
  }), { status: 200, headers: { 'content-type': 'application/fhir+json' } }))
}

/** A context confined to patient p1, with an upstream that holds nothing unless a test says otherwise. */
function confinedContext(overrides: Partial<AccessControlContext>): AccessControlContext {
  return makeAccessContext({ tokenPayload: CONFINED, serverUrl: SERVER, upstreamFetch: upstreamReturning([]), ...overrides })
}

function observation(subject: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ resourceType: 'Observation', status: 'final', subject: { reference: subject }, ...extra })
}

async function write(method: string, resourcePath: string, body?: string, options: {
  ctx?: Partial<AccessControlContext>
  query?: string
  headers?: Record<string, string>
} = {}) {
  return enforceRoleBasedFiltering(
    confinedContext({ method, resourcePath, ...options.ctx }),
    options.query ?? '',
    { body, headers: new Headers(options.headers ?? {}) },
  )
}

const stored = (subject: string) => ({ resourceType: 'Observation', id: 'o1', subject: { reference: subject } })

describe('Patient compartment writes', () => {
  useTestEnv({ ROLE_BASED_FILTERING_MODE: 'enforce' })

  describe('create', () => {
    it.serial('admits a resource that belongs to the in-context patient', async () => {
      expect((await write('POST', 'Observation', observation('Patient/p1'))).allowed).toBe(true)
      expect((await write('POST', 'Observation', observation(`${SERVER}/Patient/p1`))).allowed).toBe(true)
    })

    it.serial('refuses a resource that belongs to another patient', async () => {
      const result = await write('POST', 'Observation', observation('Patient/p2'))
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(403)
      expect(result.body?.error).toBe('access_denied')
    })

    it.serial('refuses a resource that also reaches another patient through a second compartment element', async () => {
      const body = observation('Patient/p1', { performer: [{ reference: 'Patient/p2' }] })
      expect((await write('POST', 'Observation', body)).allowed).toBe(false)
    })

    it.serial('reads the compartment elements of each type, not just subject', async () => {
      const allergy = JSON.stringify({ resourceType: 'AllergyIntolerance', patient: { reference: 'Patient/p1' } })
      const encounter = JSON.stringify({ resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p2' } })
      const appointment = JSON.stringify({ resourceType: 'Appointment', participant: [{ actor: { reference: 'Patient/p1' } }] })
      expect((await write('POST', 'AllergyIntolerance', allergy)).allowed).toBe(true)
      expect((await write('POST', 'Encounter', encounter)).allowed).toBe(false)
      expect((await write('POST', 'Appointment', appointment)).allowed).toBe(true)
    })

    it.serial('fails closed on references it cannot resolve to this server', async () => {
      for (const subject of ['https://elsewhere.example.com/fhir/Patient/p1', 'urn:uuid:4f1c', '#contained', 'Patient?identifier=x/Patient/p1']) {
        expect((await write('POST', 'Observation', observation(subject))).allowed).toBe(false)
      }
    })

    it.serial('refuses a resource that does not reference the patient at all', async () => {
      expect((await write('POST', 'Observation', observation('Group/g1'))).allowed).toBe(false)
      expect((await write('POST', 'Observation', JSON.stringify({ resourceType: 'Observation', status: 'final' }))).allowed).toBe(false)
    })

    it.serial('refuses types outside the Patient compartment and new Patient records', async () => {
      const practitioner = JSON.stringify({ resourceType: 'Practitioner', name: [{ family: 'X' }] })
      expect((await write('POST', 'Practitioner', practitioner, { ctx: { resourcePath: 'Practitioner' } })).allowed).toBe(false)
      expect((await write('POST', 'Patient', JSON.stringify({ resourceType: 'Patient' }))).allowed).toBe(false)
    })

    it.serial('refuses a body it cannot evaluate', async () => {
      expect((await write('POST', 'Observation', '<Observation xmlns="http://hl7.org/fhir"/>')).allowed).toBe(false)
      expect((await write('POST', 'Observation', undefined)).allowed).toBe(false)
      expect((await write('POST', 'Observation', JSON.stringify({ resourceType: 'Condition', subject: { reference: 'Patient/p1' } }))).allowed).toBe(false)
    })

    it.serial('refuses a conditional create', async () => {
      const result = await write('POST', 'Observation', observation('Patient/p1'), { headers: { 'if-none-exist': 'identifier=x|1' } })
      expect(result.allowed).toBe(false)
    })
  })

  describe('update', () => {
    it.serial('admits an update of a stored resource in the compartment that stays there', async () => {
      const upstreamFetch = upstreamReturning([stored('Patient/p1')])
      const result = await write('PUT', 'Observation/o1', observation('Patient/p1', { id: 'o1' }), { ctx: { upstreamFetch } })
      expect(result.allowed).toBe(true)
      const url = new URL(String(upstreamFetch.mock.calls[0][0]))
      expect(url.searchParams.get('_id')).toBe('o1')
    })

    it.serial('refuses taking over another patient\'s resource', async () => {
      const result = await write('PUT', 'Observation/o1', observation('Patient/p1', { id: 'o1' }), {
        ctx: { upstreamFetch: upstreamReturning([stored('Patient/p2')]) },
      })
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(403)
    })

    it.serial('refuses moving a resource to another patient', async () => {
      const result = await write('PUT', 'Observation/o1', observation('Patient/p2', { id: 'o1' }), {
        ctx: { upstreamFetch: upstreamReturning([stored('Patient/p1')]) },
      })
      expect(result.allowed).toBe(false)
    })

    it.serial('admits an update-as-create when nothing is stored under that id', async () => {
      expect((await write('PUT', 'Observation/o1', observation('Patient/p1', { id: 'o1' }))).allowed).toBe(true)
    })

    it.serial('answers 502 when the stored resource cannot be checked', async () => {
      const upstreamFetch = mock(async () => new Response('down', { status: 500 }))
      const result = await write('PUT', 'Observation/o1', observation('Patient/p1', { id: 'o1' }), { ctx: { upstreamFetch } })
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(502)
    })

    it.serial('refuses a conditional update', async () => {
      expect((await write('PUT', 'Observation', observation('Patient/p1'), { query: '?identifier=x|1' })).allowed).toBe(false)
    })

    it.serial('confines the Patient resource to the in-context patient by id', async () => {
      const own = JSON.stringify({ resourceType: 'Patient', id: 'p1', active: true })
      const other = JSON.stringify({ resourceType: 'Patient', id: 'p2', active: true })
      const relinked = JSON.stringify({ resourceType: 'Patient', id: 'p1', link: [{ other: { reference: 'Patient/p2' }, type: 'seealso' }] })
      expect((await write('PUT', 'Patient/p1', own)).allowed).toBe(true)
      expect((await write('PUT', 'Patient/p2', other)).allowed).toBe(false)
      expect((await write('PUT', 'Patient/p2', own)).allowed).toBe(false)
      expect((await write('PUT', 'Patient/p1', relinked)).allowed).toBe(false)
    })
  })

  describe('patch', () => {
    const jsonPatch = (ops: unknown[]) => JSON.stringify(ops)
    const fhirPathPatch = (type: string, path: string, name?: string) => JSON.stringify({
      resourceType: 'Parameters',
      parameter: [{
        name: 'operation',
        part: [
          { name: 'type', valueCode: name ? 'add' : 'replace' },
          { name: 'path', valueString: path },
          ...(name ? [{ name: 'name', valueString: name }] : []),
          { name: 'value', valueString: 'x' },
        ],
      }],
    })
    const storedOwn = { upstreamFetch: upstreamReturning([stored('Patient/p1')]) }

    it.serial('admits a patch that leaves the compartment elements alone', async () => {
      expect((await write('PATCH', 'Observation/o1', jsonPatch([{ op: 'replace', path: '/status', value: 'amended' }]), { ctx: storedOwn })).allowed).toBe(true)
      expect((await write('PATCH', 'Observation/o1', fhirPathPatch('Observation', 'Observation.status'), { ctx: storedOwn })).allowed).toBe(true)
    })

    it.serial('refuses a patch that could change the compartment reference', async () => {
      const refused = [
        jsonPatch([{ op: 'replace', path: '/subject/reference', value: 'Patient/p2' }]),
        jsonPatch([{ op: 'move', from: '/performer/0', path: '/note/0' }]),
        jsonPatch([{ op: 'replace', path: '', value: {} }]),
        fhirPathPatch('Observation', 'Observation.subject'),
        fhirPathPatch('Observation', 'Observation', 'performer'),
        fhirPathPatch('Observation', 'Observation.text | Observation.subject'),
      ]
      for (const body of refused) {
        expect((await write('PATCH', 'Observation/o1', body, { ctx: storedOwn })).allowed).toBe(false)
      }
    })

    it.serial('refuses a patch of another patient\'s resource and a patch it cannot read', async () => {
      const ok = jsonPatch([{ op: 'replace', path: '/status', value: 'amended' }])
      expect((await write('PATCH', 'Observation/o1', ok, { ctx: { upstreamFetch: upstreamReturning([stored('Patient/p2')]) } })).allowed).toBe(false)
      expect((await write('PATCH', 'Observation/o1', '<diff/>', { ctx: storedOwn })).allowed).toBe(false)
    })
  })

  describe('delete', () => {
    it.serial('admits deleting a resource in the compartment, or one that is not there', async () => {
      expect((await write('DELETE', 'Observation/o1', undefined, { ctx: { upstreamFetch: upstreamReturning([stored('Patient/p1')]) } })).allowed).toBe(true)
      expect((await write('DELETE', 'Observation/o1')).allowed).toBe(true)
    })

    it.serial('refuses deleting another patient\'s resource', async () => {
      const result = await write('DELETE', 'Observation/o1', undefined, { ctx: { upstreamFetch: upstreamReturning([stored('Patient/p2')]) } })
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(403)
    })

    it.serial('refuses conditional and cascading deletes', async () => {
      const ctx = { upstreamFetch: upstreamReturning([stored('Patient/p1')]) }
      expect((await write('DELETE', 'Observation', undefined, { query: '?code=x' })).allowed).toBe(false)
      expect((await write('DELETE', 'Observation/o1', undefined, { ctx, query: '?_cascade=delete' })).allowed).toBe(false)
      expect((await write('DELETE', 'Observation/o1', undefined, { ctx, headers: { 'x-cascade': 'delete' } })).allowed).toBe(false)
    })
  })

  describe('modes', () => {
    it.serial('audit-only logs and admits what enforce would refuse', async () => {
      process.env.ROLE_BASED_FILTERING_MODE = 'audit-only'
      expect((await write('POST', 'Observation', observation('Patient/p2'))).allowed).toBe(true)
    })

    it.serial('disabled checks nothing', async () => {
      process.env.ROLE_BASED_FILTERING_MODE = 'disabled'
      const upstreamFetch = upstreamReturning([stored('Patient/p2')])
      expect((await write('DELETE', 'Observation/o1', undefined, { ctx: { upstreamFetch } })).allowed).toBe(true)
      expect(upstreamFetch).not.toHaveBeenCalled()
    })
  })

  describe('who is confined', () => {
    it.serial('confines a user who is a patient the same way', async () => {
      const ctx = { tokenPayload: { scope: 'openid user/Observation.cu', fhirUser: 'Patient/p1' } }
      expect((await write('POST', 'Observation', observation('Patient/p1'), { ctx })).allowed).toBe(true)
      expect((await write('POST', 'Observation', observation('Patient/p2'), { ctx })).allowed).toBe(false)
    })

    it.serial('leaves a practitioner with user-level scopes unconfined', async () => {
      const ctx = { tokenPayload: { scope: 'openid user/Observation.cu', fhirUser: 'Practitioner/dr-smith' } }
      expect((await write('POST', 'Observation', observation('Patient/p2'), { ctx })).allowed).toBe(true)
    })
  })

  it.serial('only admits what a confined search finds again', async () => {
    const performedOnly = observation('Group/g1', { performer: [{ reference: 'Patient/p1' }] })
    expect((await write('POST', 'Observation', performedOnly)).allowed).toBe(false)
  })
})

describe('Patient compartment reads', () => {
  useTestEnv({ ROLE_BASED_FILTERING_MODE: 'enforce' })

  const read = (resourcePath: string, options: { method?: string; query?: string; ctx?: Partial<AccessControlContext> } = {}) =>
    enforceRoleBasedFiltering(confinedContext({ method: options.method ?? 'GET', resourcePath, ...options.ctx }), options.query ?? '')

  describe('requests no search parameter can confine', () => {
    it.serial('refuses searches and history at the server base', async () => {
      for (const [path, method, query] of [['', 'GET', '?_type=Observation'], ['_history', 'GET', ''], ['_search', 'POST', ''], ['$meta', 'GET', '']]) {
        const result = await read(path, { method, query })
        expect(result.allowed).toBe(false)
        expect(result.status).toBe(403)
      }
      expect((await read('metadata')).allowed).toBe(true)
    })

    it.serial('refuses type-level history and operations on compartment types only', async () => {
      expect((await read('Observation/_history')).allowed).toBe(false)
      expect((await read('Observation/$lastn')).allowed).toBe(false)
      expect((await read('Patient/$everything')).allowed).toBe(false)
      expect((await read('ValueSet/_history')).allowed).toBe(true)
      expect((await read('ValueSet/$expand', { query: '?url=x' })).allowed).toBe(true)
      expect((await read('Patient/p1/$everything')).allowed).toBe(true)
    })

    it.serial('confines a user who is a patient the same way', async () => {
      const result = await read('', { query: '?_type=Observation', ctx: { tokenPayload: { scope: 'user/*.rs', fhirUser: 'Patient/p1' } } })
      expect(result.allowed).toBe(false)
    })

    it.serial('audit-only admits them unchanged', async () => {
      process.env.ROLE_BASED_FILTERING_MODE = 'audit-only'
      const result = await read('', { query: '?_type=Observation' })
      expect(result.allowed).toBe(true)
      expect(result.modifiedQueryString).toBe('?_type=Observation')
    })
  })

  describe('searches', () => {
    it.serial('narrows every compartment type by its own search parameter', async () => {
      const narrowed = async (type: string) => (await read(type)).modifiedQueryString
      expect(await narrowed('Appointment')).toBe('?patient=Patient/p1')
      expect(await narrowed('Composition')).toBe('?patient=Patient/p1')
      expect(await narrowed('ExplanationOfBenefit')).toBe('?patient=Patient/p1')
      expect(await narrowed('AdverseEvent')).toBe('?subject=Patient/p1')
      expect(await narrowed('Group')).toBe('?member=Patient/p1')
      expect(await narrowed('Patient')).toBe('?_id=p1')
      expect(await narrowed('Practitioner')).toBe('')
    })

    it.serial('narrows a compartment search by its target type and refuses another patient\'s', async () => {
      expect((await read('Encounter/e1/Observation')).modifiedQueryString).toBe('?patient=Patient/p1')
      expect((await read('Patient/p2/Observation')).allowed).toBe(false)
    })
  })

  describe('instances', () => {
    it.serial('checks ownership of any compartment type through its search parameter', async () => {
      const upstreamFetch = upstreamReturning([])
      const result = await read('Composition/c1', { ctx: { upstreamFetch } })
      expect(result.allowed).toBe(false)
      const url = new URL(String(upstreamFetch.mock.calls[0][0]))
      expect(url.pathname).toEndWith('/Composition')
      expect(url.searchParams.get('_id')).toBe('c1')
      expect(url.searchParams.get('patient')).toBe('Patient/p1')
    })

    it.serial('admits a read only on an answer that holds the requested resource itself', async () => {
      const answering = (resource: Record<string, unknown>) => ({ upstreamFetch: upstreamReturning([resource]) })
      expect((await read('Composition/c1', { ctx: answering({ resourceType: 'Composition', id: 'c1' }) })).allowed).toBe(true)
      const outcome = { resourceType: 'OperationOutcome', issue: [{ severity: 'warning', code: 'processing' }] }
      for (const resource of [outcome, { resourceType: 'Composition', id: 'c2' }, { resourceType: 'Patient', id: 'c1' }]) {
        expect((await read('Composition/c1', { ctx: answering(resource) })).allowed).toBe(false)
      }
    })

    it.serial('checks ownership before an instance operation, whatever the method', async () => {
      expect((await read('Observation/o1/$meta-add', { method: 'POST' })).allowed).toBe(false)
      const owned = { upstreamFetch: upstreamReturning([stored('Patient/p1')]) }
      expect((await read('Observation/o1/$meta-add', { method: 'POST', ctx: owned })).allowed).toBe(true)
    })

    it.serial('keeps operations that change a record to records in the compartment', async () => {
      const shared = { upstreamFetch: upstreamReturning([{ resourceType: 'Organization', id: 'org1' }]) }
      expect((await read('Organization/org1/$meta-delete', { method: 'POST', ctx: shared })).allowed).toBe(false)
      const other = { upstreamFetch: upstreamReturning([stored('Patient/p2')]) }
      expect((await read('Observation/o1/$meta-delete', { method: 'POST', ctx: other })).allowed).toBe(false)
    })

    it.serial('leaves types outside the compartment alone', async () => {
      const upstreamFetch = upstreamReturning([])
      expect((await read('Practitioner/pr1', { ctx: { upstreamFetch } })).allowed).toBe(true)
      expect(upstreamFetch).not.toHaveBeenCalled()
    })
  })

  describe('audit-only logs a patient grant, and still narrows the searches of a patient user', () => {
    const PATIENT_USER = { scope: 'openid user/*.rs', fhirUser: 'Patient/p1' }
    const audited = (tokenPayload: Record<string, unknown>, resourcePath: string, upstreamFetch = upstreamReturning([])) => {
      process.env.ROLE_BASED_FILTERING_MODE = 'audit-only'
      return read(resourcePath, { query: '?code=x', ctx: { tokenPayload, upstreamFetch } })
    }

    it.serial('leaves a patient grant unnarrowed and logs the narrowing enforce would add', async () => {
      const info = spyOn(logger.fhir, 'info')
      try {
        for (const type of ['Observation', 'Patient']) {
          const result = await audited(CONFINED, type)
          expect(result.allowed).toBe(true)
          expect(result.modifiedQueryString).toBe('?code=x')
        }
        const narrowings = info.mock.calls.filter(([message]) => message === 'Patient-compartment narrowing not applied (audit-only)')
        expect(narrowings).toHaveLength(2)
        expect(narrowings[0][1]).toMatchObject({ resourcePath: 'Observation', wouldNarrowTo: '?code=x&patient=Patient/p1' })
      } finally {
        info.mockRestore()
      }
    })

    it.serial('narrows the searches of a patient user, as before patient grants were confined, and only logs other reads', async () => {
      expect((await audited(PATIENT_USER, 'Observation')).modifiedQueryString).toBe('?code=x&patient=Patient/p1')
      expect((await audited(PATIENT_USER, 'Patient/p2')).allowed).toBe(true)
    })

    it.serial('checks the ownership of a patient grant and logs, without refusing, what enforce would refuse', async () => {
      const warn = spyOn(logger.fhir, 'warn')
      try {
        const upstreamFetch = upstreamReturning([])
        expect((await audited(CONFINED, 'Observation/o9', upstreamFetch)).allowed).toBe(true)
        expect(upstreamFetch).toHaveBeenCalledTimes(1)
        expect((await audited(CONFINED, 'Patient/p2')).allowed).toBe(true)
        const refusals = warn.mock.calls.filter(([message]) => message === 'Read outside the patient compartment')
        expect(refusals).toHaveLength(2)
        expect(refusals.every(([, fields]) => isRecord(fields) && fields.wouldDeny === true)).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })
  })
})

describe('Patient compartment Binary, through Binary.securityContext', () => {
  useTestEnv({ ROLE_BASED_FILTERING_MODE: 'enforce' })

  const binary = (securityContext?: string, extra: Record<string, unknown> = {}) => ({
    resourceType: 'Binary',
    contentType: 'model/gltf-binary',
    data: 'Z2xURg==',
    ...(securityContext === undefined ? {} : { securityContext: { reference: securityContext } }),
    ...extra,
  })
  const storedBinary = (securityContext?: string) => ({ upstreamFetch: upstreamReturning([binary(securityContext, { id: 'b1' })]) })
  const read = (resourcePath: string, options: { method?: string; ctx?: Partial<AccessControlContext> } = {}) =>
    enforceRoleBasedFiltering(confinedContext({ method: options.method ?? 'GET', resourcePath, ...options.ctx }), '')

  it.serial('admits creating a JSON Binary whose securityContext is the in-context patient', async () => {
    expect((await write('POST', 'Binary', JSON.stringify(binary('Patient/p1')))).allowed).toBe(true)
    expect((await write('POST', 'Binary', JSON.stringify(binary(`${SERVER}/Patient/p1`)))).allowed).toBe(true)
  })

  it.serial('refuses a Binary whose securityContext is missing, another patient or not a patient', async () => {
    for (const context of [undefined, 'Patient/p2', 'DocumentReference/d1', 'urn:uuid:4f1c', 'https://elsewhere.example.com/fhir/Patient/p1']) {
      const result = await write('POST', 'Binary', JSON.stringify(binary(context)))
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(403)
    }
  })

  it.serial('refuses raw bytes, which carry no securityContext', async () => {
    const result = await write('POST', 'Binary', 'glTF\u0002\u0000\u0000\u0000', { headers: { 'content-type': 'model/gltf-binary' } })
    expect(result.allowed).toBe(false)
    expect(result.status).toBe(403)
  })

  it.serial('checks the stored Binary before an update, patch or delete', async () => {
    const own = JSON.stringify(binary('Patient/p1', { id: 'b1' }))
    const upstreamFetch = storedBinary('Patient/p1').upstreamFetch
    expect((await write('PUT', 'Binary/b1', own, { ctx: { upstreamFetch } })).allowed).toBe(true)
    const url = new URL(String(upstreamFetch.mock.calls[0][0]))
    expect(url.pathname).toEndWith('/Binary')
    expect(url.searchParams.get('_id')).toBe('b1')

    expect((await write('PUT', 'Binary/b1', own, { ctx: storedBinary('Patient/p2') })).allowed).toBe(false)
    expect((await write('PUT', 'Binary/b1', own, { ctx: storedBinary() })).allowed).toBe(false)
    expect((await write('DELETE', 'Binary/b1', undefined, { ctx: storedBinary('Patient/p2') })).allowed).toBe(false)
    expect((await write('DELETE', 'Binary/b1', undefined, { ctx: storedBinary('Patient/p1') })).allowed).toBe(true)
  })

  it.serial('refuses a patch that could move the securityContext', async () => {
    const ctx = storedBinary('Patient/p1')
    const move = JSON.stringify([{ op: 'replace', path: '/securityContext/reference', value: 'Patient/p2' }])
    const keep = JSON.stringify([{ op: 'replace', path: '/contentType', value: 'model/gltf+json' }])
    expect((await write('PATCH', 'Binary/b1', move, { ctx })).allowed).toBe(false)
    expect((await write('PATCH', 'Binary/b1', keep, { ctx })).allowed).toBe(true)
  })

  it.serial('reads a Binary only when its stored securityContext is the in-context patient', async () => {
    const own = storedBinary('Patient/p1')
    expect((await read('Binary/b1', { ctx: own })).allowed).toBe(true)
    const url = new URL(String(own.upstreamFetch.mock.calls[0][0]))
    expect(url.pathname).toEndWith('/Binary')
    expect(url.searchParams.get('_id')).toBe('b1')
    expect(url.searchParams.has('patient')).toBe(false)

    expect((await read('Binary/b1', { ctx: storedBinary('Patient/p2') })).allowed).toBe(false)
    expect((await read('Binary/b1', { ctx: storedBinary() })).allowed).toBe(false)
    expect((await read('Binary/b1')).allowed).toBe(false)
  })

  it.serial('refuses Binary searches and history, which no search parameter can confine', async () => {
    for (const [path, method] of [['Binary', 'GET'], ['Binary/_search', 'POST'], ['Binary/_history', 'GET'], ['Binary/b1/_history', 'GET']]) {
      const result = await read(path, { method, ctx: storedBinary('Patient/p1') })
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(403)
    }
  })
})

describe('patientCompartmentVerdict', () => {
  it('places a Binary through its securityContext alone', () => {
    const own = { resourceType: 'Binary', contentType: 'text/plain', securityContext: { reference: 'Patient/p1' } }
    expect(patientCompartmentVerdict(own, 'p1', SERVER).member).toBe(true)
    expect(patientCompartmentVerdict({ ...own, securityContext: { reference: 'Patient/p2' } }, 'p1', SERVER).member).toBe(false)
    expect(patientCompartmentVerdict({ resourceType: 'Binary', contentType: 'text/plain' }, 'p1', SERVER).member).toBe(false)
  })

  it('follows nested element paths and the where(resolve() is Patient) restriction', () => {
    const carePlan = { resourceType: 'CarePlan', subject: { reference: 'Patient/p1' }, activity: [{ detail: { performer: [{ reference: 'Practitioner/x' }] } }] }
    expect(patientCompartmentVerdict(carePlan, 'p1', SERVER).member).toBe(true)
    const audit = { resourceType: 'AuditEvent', agent: [{ who: { reference: 'Device/d' } }], entity: [{ what: { reference: 'Patient/p1' } }] }
    expect(patientCompartmentVerdict(audit, 'p1', SERVER).member).toBe(true)
  })

  it('ignores logical references without a literal reference', () => {
    const obs = { resourceType: 'Observation', subject: { reference: 'Patient/p1/_history/3' }, performer: [{ identifier: { value: 'x' } }] }
    expect(patientCompartmentVerdict(obs, 'p1', SERVER).member).toBe(true)
  })

  it('lets a contained non-Patient sit in a compartment element, as Medicare puts the payor on a Coverage', () => {
    const coverage = {
      resourceType: 'Coverage',
      contained: [{ resourceType: 'Organization', id: 'cms-org', name: 'CMS' }],
      beneficiary: { reference: 'Patient/p1' },
      payor: [{ reference: '#cms-org' }],
    }
    expect(patientCompartmentVerdict(coverage, 'p1', SERVER).member).toBe(true)
    const embeddedPatient = { ...coverage, contained: [{ resourceType: 'Patient', id: 'cms-org' }] }
    expect(patientCompartmentVerdict(embeddedPatient, 'p1', SERVER).member).toBe(false)
    expect(patientCompartmentVerdict({ ...coverage, contained: [] }, 'p1', SERVER).member).toBe(false)
  })

  it('does not treat prototype keys as resource types', () => {
    expect(patientCompartmentVerdict({ resourceType: 'constructor' }, 'p1', SERVER).member).toBe(false)
  })
})

describe('patchRefusal', () => {
  const guarded = new Set(['id', 'subject', 'performer'])

  it('decodes JSON Pointer escapes before comparing', () => {
    expect(patchRefusal(JSON.parse('[{"op":"add","path":"/sub~1ject","value":1}]'), 'Observation', guarded)).toBeNull()
    expect(patchRefusal([{ op: 'replace', path: '/id', value: 'o2' }], 'Observation', guarded)).not.toBeNull()
  })

  it('accepts FHIRPath indexers but no functions or operators', () => {
    const op = (path: string) => ({ resourceType: 'Parameters', parameter: [{ name: 'operation', part: [{ name: 'type', valueCode: 'delete' }, { name: 'path', valueString: path }] }] })
    expect(patchRefusal(op('Observation.note[0]'), 'Observation', guarded)).toBeNull()
    expect(patchRefusal(op('Observation.note.where(true)'), 'Observation', guarded)).not.toBeNull()
    expect(patchRefusal(op('Condition.note'), 'Observation', guarded)).not.toBeNull()
  })
})

describe('the patients a record is about, for consent', () => {
  const task = { resourceType: 'Task', for: { reference: 'Patient/b' }, requester: { reference: 'Practitioner/dr' }, owner: { reference: `${SERVER}/Practitioner/owner` } }

  it('takes a linked record\'s patient from its linking element, and a compartment record\'s from the compartment', () => {
    expect(recordPatients(task, SERVER)).toEqual(['b'])
    expect(recordPatients({ resourceType: 'Device', patient: { reference: `${SERVER}/Patient/b` } }, SERVER)).toEqual(['b'])
    expect(recordPatients({ resourceType: 'Contract', subject: [{ reference: 'Patient/b' }, { reference: 'Group/g' }] }, SERVER)).toEqual(['b'])
    expect(recordPatients({ resourceType: 'Observation', subject: { reference: 'Patient/a' } }, SERVER)).toEqual(['a'])
    expect(recordPatients({ resourceType: 'Device', patient: { reference: 'https://elsewhere.example/Patient/b' } }, SERVER)).toEqual([])
  })

  it('names who handles a Task by its requester or owner on this server, and nobody for other types', () => {
    expect(handledBy(task, 'Practitioner/dr', SERVER)).toBe(true)
    expect(handledBy(task, 'Practitioner/owner', SERVER)).toBe(true)
    expect(handledBy(task, 'Practitioner/other', SERVER)).toBe(false)
    expect(handledBy({ ...task, requester: { reference: 'https://elsewhere.example/Practitioner/dr' } }, 'Practitioner/dr', SERVER)).toBe(false)
    expect(handledBy({ resourceType: 'Device', owner: { reference: 'Practitioner/dr' } }, 'Practitioner/dr', SERVER)).toBe(false)
  })
})
