// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { makeLaunchSession } from '@proxy-smart/auth/testing'
import { clearPersonCache } from '../src/lib/consent/person-resolver'
import { clearRelations } from '../src/lib/related-person'
import { config } from '../src/config'
import { checkUserRestrictions } from '../src/lib/client-user-restrictions'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { mockLoggerModule } from './helpers/mock-logger'

mockLoggerModule()

const UPSTREAM = 'http://sign-in.test/fhir'
let allowedFhirUserTypes: string[] = []

mockFhirServerStore({
  ensureServersInitialized: async () => {},
  getAllServers: async () => [{ name: 'hapi', identifier: 'hapi', url: UPSTREAM, lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } }],
})
mock.module('@/lib/smart-client-config-cache', () => ({
  getClientUserRestrictions: async () => ({ allowedFhirUserTypes, requiredRoles: [] }),
  getSmartClientConfig: async () => ({ redirectUris: [] }),
  getRegisteredRedirectUris: async () => [],
  invalidateClientConfig: () => {},
  clearClientConfigCache: () => {},
}))

const { resolveIdentities } = await import('../src/routes/auth/oauth/shared')

const realFetch = globalThis.fetch
const OWN = { reference: 'Patient/carer', resourceType: 'Patient' } as const
const FOR_ANNA = { reference: 'RelatedPerson/r1', resourceType: 'RelatedPerson', patient: 'anna', display: 'Anna Example' } as const

type Res = Record<string, unknown>
const relative = (id: string, change: Res = {}): Res => ({ resourceType: 'RelatedPerson', id, patient: { reference: 'Patient/anna' }, ...change })
const person = (...references: string[]): Res => ({ resourceType: 'Person', id: 'carer', link: references.map((reference) => ({ target: { reference } })) })
const ANNA: Res = { resourceType: 'Patient', id: 'anna', name: [{ given: ['Anna'], family: 'Example' }] }

function serve(...stored: Res[]) {
  globalThis.fetch = fakeFetch((url) => {
    const { pathname, searchParams } = new URL(url)
    const [type, id = searchParams.get('_id')] = pathname.slice('/fhir/'.length).split('/')
    const found = stored.find((resource) => resource.resourceType === type && resource.id === id)
    if (!searchParams.has('_id')) return found ? jsonResponse(found) : jsonResponse({}, 404)
    if (found?.failing) return jsonResponse({}, 400)
    return jsonResponse({ resourceType: 'Bundle', type: 'searchset', entry: found ? [{ resource: found }] : [] })
  })
}

const offered = (fhirUser = 'Person/carer') =>
  resolveIdentities(makeLaunchSession({ clientId: 'portal', aud: `${config.baseUrl}/${config.name}/hapi/R4`, fhirUser }))

describe('whom a user may sign in as', () => {
  beforeEach(() => {
    allowedFhirUserTypes = []
    clearPersonCache()
    clearRelations()
  })
  afterEach(() => { globalThis.fetch = realFetch })

  it.serial('offers their own record and each patient they act for, by name', async () => {
    serve(person('Patient/carer', 'RelatedPerson/r1'), relative('r1'), ANNA)
    expect(await offered()).toEqual([OWN, FOR_ANNA])
  })

  it.serial('leaves out a relation that ended', async () => {
    serve(person('Patient/carer', 'RelatedPerson/r1', 'RelatedPerson/r2'), relative('r1', { active: false }), relative('r2', { period: { end: '2020-01-01' } }), ANNA)
    expect(await offered()).toEqual([OWN])
  })

  it.serial('offers no relatives to an app that admits only patients', async () => {
    allowedFhirUserTypes = ['Patient']
    serve(person('Patient/carer', 'RelatedPerson/r1'), relative('r1'), ANNA)
    expect(await offered()).toEqual([OWN])
  })

  it.serial('still offers the rest when one relation cannot be read, and fails when nothing is left', async () => {
    const unreadable = relative('r1', { failing: true })
    serve(person('Patient/carer', 'RelatedPerson/r1'), unreadable, ANNA)
    expect(await offered()).toEqual([OWN])
    clearPersonCache()
    serve(person('RelatedPerson/r1'), unreadable, ANNA)
    await expect(offered()).rejects.toThrow('could not be read')
  })

  it.serial('finds the patient behind an account that is itself a RelatedPerson', async () => {
    serve(relative('r1'), ANNA)
    expect(await offered('RelatedPerson/r1')).toEqual([FOR_ANNA])
  })

  it.serial('admits a Person to an app for relatives only while they act for someone', async () => {
    const admit = (acts: boolean) => checkUserRestrictions({ azp: 'portal', sub: 'u1', fhirUser: 'Person/carer' }, {
      restrictions: async () => ({ allowedFhirUserTypes: ['RelatedPerson'], requiredRoles: [] }),
      linkedIdentity: async () => undefined,
      linksRelative: async () => acts,
    })
    expect(await admit(true)).toEqual({ allowed: true })
    expect(await admit(false)).toMatchObject({ allowed: false })
  })
})
