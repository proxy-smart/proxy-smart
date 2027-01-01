// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { authorizeLaunchMint, type LaunchMintDeps, type PatientReach } from '../src/lib/launch-authorization'

const server = { url: 'https://fhir.example.com', identifier: 'hapi' }

const APP = 'ehr-app'
const consenting = (patients: readonly string[]) => async ({ patientId }: PatientReach) => patients.includes(patientId)

function deps(ownPatient: string | null, practitioner?: string, consentPermits: LaunchMintDeps['consentPermits'] = consenting(['1005'])): LaunchMintDeps {
  return {
    server: async () => server,
    ownPatientId: async () => ownPatient,
    practitionerOf: async () => practitioner,
    relatedPatientId: async (relative) => (relative === 'RelatedPerson/r1' ? '1005' : null),
    consentPermits,
  }
}

describe('who may mint a launch code', () => {
  it('lets a member launch for their own patient record, named either way', async () => {
    const member = { sub: 'u1', fhirUser: 'Person/p1' }
    expect(await authorizeLaunchMint(member, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps('1005'))).toEqual({ allowed: true })
    expect(await authorizeLaunchMint(member, { patient: '1005', clientId: APP }, 'Bearer t', deps('1005'))).toEqual({ allowed: true })
  })

  it('refuses a member launching for someone else\'s patient record', async () => {
    const member = { sub: 'u2', fhirUser: 'Person/p2' }
    expect((await authorizeLaunchMint(member, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps('2002'))).allowed).toBe(false)
  })

  it('lets a relative launch for the patient they act for, and for nobody once the relation ended', async () => {
    const mint = (fhirUser: string, patient: string) => authorizeLaunchMint({ sub: 'u5', fhirUser }, { patient, clientId: APP }, 'Bearer t', deps('2002'))
    expect(await mint('RelatedPerson/r1', '1005')).toEqual({ allowed: true })
    expect((await mint('RelatedPerson/r1', '2002')).allowed).toBe(false)
    expect((await mint('RelatedPerson/ended', '1005')).allowed).toBe(false)
  })

  it('refuses a caller with no record of their own', async () => {
    expect((await authorizeLaunchMint({ sub: 'u3', fhirUser: 'Person/p3' }, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps(null))).allowed).toBe(false)
  })

  it('tells a caller whose token names no fhirUser to ask for that scope', async () => {
    const decision = await authorizeLaunchMint({ sub: 'u4' }, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps(null))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.reason).toContain('fhirUser scope')
  })

  it('lets a practitioner launch for a patient whose consent permits them, directly or through their Person', async () => {
    expect(await authorizeLaunchMint({ fhirUser: 'Practitioner/dr' }, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps(null))).toEqual({ allowed: true })
    expect(await authorizeLaunchMint({ fhirUser: 'Person/dr' }, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps(null, 'Practitioner/dr'))).toEqual({ allowed: true })
  })

  it('only lets a launch name the caller as fhirUser', async () => {
    const member = { sub: 'u1', fhirUser: 'Person/p1' }
    expect((await authorizeLaunchMint(member, { fhirUser: 'Practitioner/dr', clientId: APP }, 'Bearer t', deps('1005'))).allowed).toBe(false)
    expect(await authorizeLaunchMint(member, { fhirUser: 'Person/p1', clientId: APP }, 'Bearer t', deps('1005'))).toEqual({ allowed: true })
  })

  it('refuses a practitioner the patient\'s consent does not let reach them', async () => {
    const decision = await authorizeLaunchMint({ fhirUser: 'Practitioner/dr' }, { patient: 'Patient/2002', clientId: APP }, 'Bearer t', deps(null))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.reason).toContain('consent')
  })

  it('asks the consent about the app being launched, on the server it is launched for', async () => {
    const asked: PatientReach[] = []
    const other = { url: 'https://fhir-2.example.com', identifier: 'hapi-2' }
    const caller = { fhirUser: 'Practitioner/dr' }
    await authorizeLaunchMint(caller, { patient: 'Patient/1005', clientId: APP, server: other }, 'Bearer t', deps(null, undefined, async (reach) => {
      asked.push(reach)
      return true
    }))
    expect(asked).toEqual([{ caller, patientId: '1005', clientId: APP, server: other }])
  })

  it('never asks the consent when a patient launches into their own record', async () => {
    let asked = false
    const member = { sub: 'u1', fhirUser: 'Person/p1' }
    const decision = await authorizeLaunchMint(member, { patient: 'Patient/1005', clientId: APP }, 'Bearer t', deps('1005', undefined, async () => {
      asked = true
      return false
    }))
    expect(decision).toEqual({ allowed: true })
    expect(asked).toBe(false)
  })
})
