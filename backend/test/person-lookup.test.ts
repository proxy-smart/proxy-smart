// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, mock } from 'bun:test'

const SERVER = 'https://fhir.example.com'
const person = (id: string) => ({
  resourceType: 'Person',
  id,
  active: true,
  link: [{ target: { reference: 'Patient/pat-1' }, assurance: 'level3' }],
})

const calls = new Map<string, number>()
const answers = new Map<string, (call: number) => Response>()

mock.module('@/lib/upstream-fetch', () => ({
  upstreamFetch: async (url: string) => {
    const path = new URL(url).pathname
    const call = (calls.get(path) ?? 0) + 1
    calls.set(path, call)
    return answers.get(path)?.(call) ?? new Response(null, { status: 404 })
  },
}))

const { resolvePerson, resolveFhirUserForClient, verifyPatientLinkOnly } = await import('../src/lib/consent/person-resolver')

const token = (fhirUser: string) => ({ sub: 'u', scope: 'openid', fhirUser, patient: 'pat-1' })

describe('looking up the Person a fhirUser names', () => {
  it('asks the server again after a failed lookup instead of caching it as not found', async () => {
    answers.set('/Person/flaky', (call) => call === 1
      ? new Response(null, { status: 503 })
      : new Response(JSON.stringify(person('flaky')), { status: 200 }))

    expect((await resolvePerson(token('Person/flaky'), 'flaky-server', SERVER, 'Bearer t')).success).toBe(false)
    const retried = await resolvePerson(token('Person/flaky'), 'flaky-server', SERVER, 'Bearer t')
    expect(retried.success).toBe(true)
    expect(calls.get('/Person/flaky')).toBe(2)
  })

  it('keeps a not-found answer cached', async () => {
    await resolvePerson(token('Person/gone'), 'gone-server', SERVER, 'Bearer t')
    expect((await resolvePerson(token('Person/gone'), 'gone-server', SERVER, 'Bearer t')).cached).toBe(true)
    expect(calls.get('/Person/gone')).toBe(1)
  })

  it('does not take a RelatedPerson for the Person with the same id', async () => {
    answers.set('/Person/kin', () => new Response(JSON.stringify(person('kin')), { status: 200 }))

    expect((await resolvePerson(token('RelatedPerson/kin'), 'kin-server', SERVER, 'Bearer t')).success).toBe(false)
    expect(await resolveFhirUserForClient(`${SERVER}/RelatedPerson/kin`, true, SERVER, 'kin-server', 'Bearer t')).toBeUndefined()
    expect(await verifyPatientLinkOnly(token('RelatedPerson/kin'), 'kin-server', SERVER, 'Bearer t'))
      .toMatchObject({ verified: true, reason: 'fhirUser is not a Person reference' })
    expect(calls.has('/Person/kin')).toBe(false)
  })
})
