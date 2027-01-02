// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * MAD MAX goals:
 *  - Measurable: no signed-in user adds an identity to a Person, by create, update or patch, at patient or
 *    user level; edits that keep the links, a Person for one's own record, and backend services still pass.
 *  - Achievable: the access decision with a stand-in upstream.
 *  - Desirable: HIGH, a Person's links decide whom its account signs in as.
 */
import { describe, expect, it, mock } from 'bun:test'
import { enforceRoleBasedFiltering, type AccessControlContext } from '../src/lib/smart-access-control'
import { makeAccessContext } from './helpers/access-context'
import { useTestEnv } from './helpers/test-env'

const SERVER = 'https://fhir.example.com/fhir'
const PATIENT = { scope: 'openid patient/*.cruds', fhirUser: 'Patient/p1', patient: 'p1' }
const CLINICIAN = { scope: 'openid user/*.cruds', fhirUser: 'Practitioner/dr-1' }
const SERVICE = { scope: 'system/*.cruds' }

const person = (...links: string[]) => ({ resourceType: 'Person', id: 'me', link: links.map((reference) => ({ target: { reference } })) })
const assured = (assurance: string) => ({ resourceType: 'Person', id: 'me', link: [{ target: { reference: 'Patient/p1' }, assurance }] })

async function write(tokenPayload: AccessControlContext['tokenPayload'], method: string, resourcePath: string, body: unknown, stored: object | null = person('Patient/p1')) {
  const upstreamFetch = mock(async () => new Response(JSON.stringify({
    resourceType: 'Bundle', type: 'searchset', entry: stored ? [{ resource: stored }] : [],
  }), { status: 200, headers: { 'content-type': 'application/fhir+json' } }))
  const ctx = makeAccessContext({ tokenPayload, serverUrl: SERVER, method, resourcePath, upstreamFetch })
  return (await enforceRoleBasedFiltering(ctx, '', { body: JSON.stringify(body), headers: new Headers() })).allowed
}

describe('the identities a Person links to', () => {
  useTestEnv({ ROLE_BASED_FILTERING_MODE: 'enforce' })

  for (const identity of ['Practitioner/dr-2', 'RelatedPerson/r1', 'Person/other', `${SERVER}/Practitioner/dr-2`]) {
    it.serial(`cannot gain ${identity} from the patient`, async () => {
      expect(await write(PATIENT, 'PUT', 'Person/me', person('Patient/p1', identity))).toBe(false)
      expect(await write(PATIENT, 'POST', 'Person', person('Patient/p1', identity), null)).toBe(false)
    })

    it.serial(`cannot gain ${identity} from a clinician`, async () => {
      const own = person('Practitioner/dr-1')
      expect(await write(CLINICIAN, 'PUT', 'Person/me', person('Practitioner/dr-1', identity), own)).toBe(false)
      expect(await write(CLINICIAN, 'PATCH', 'Person/me', [{ op: 'add', path: '/link/-', value: { target: { reference: identity } } }], own)).toBe(false)
    })
  }

  it.serial('stay as they are when the patient edits the rest', async () => {
    const stored = person('Patient/p1', 'RelatedPerson/r1')
    expect(await write(PATIENT, 'PUT', 'Person/me', { ...stored, telecom: [{ system: 'phone', value: '1' }] }, stored)).toBe(true)
    expect(await write(PATIENT, 'PUT', 'Person/me', person('Patient/p1'), stored)).toBe(true)
  })

  it.serial('keep their assurance level or lose some, never gain any', async () => {
    expect(await write(PATIENT, 'PUT', 'Person/me', assured('level3'), assured('level2'))).toBe(false)
    expect(await write(PATIENT, 'PUT', 'Person/me', assured('level2'))).toBe(false)
    expect(await write(PATIENT, 'POST', 'Person', assured('level2'), null)).toBe(false)
    expect(await write(PATIENT, 'PUT', 'Person/me', assured('level2'), assured('level2'))).toBe(true)
  })

  it.serial('are not touched by a clinician who patches the phone number', async () => {
    expect(await write(CLINICIAN, 'PATCH', 'Person/me', [{ op: 'replace', path: '/telecom/0/value', value: '2' }])).toBe(true)
  })

  it.serial('may name the patient\'s own record on a new Person', async () => {
    expect(await write(PATIENT, 'POST', 'Person', person('Patient/p1'), null)).toBe(true)
  })

  it.serial('are written by a backend service', async () => {
    expect(await write(SERVICE, 'PUT', 'Person/me', person('Patient/p1', 'RelatedPerson/r1'))).toBe(true)
  })
})
