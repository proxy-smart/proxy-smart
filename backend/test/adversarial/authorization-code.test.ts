// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { randomBytes } from 'crypto'
import { decodeJwt } from 'jose'
import { errorCode, fhir, onNode, publicFhirBase, secondFhirBase, tokensFrom, userToken, type HttpResult } from './client'
import { OTHER_APP_REDIRECT, authorizeOnly, exchangeCode, mintLaunch, signIn, type AppRedirect, type AuthorizeRequest } from './browser'
import { mintShare } from './shl-client'
import { NARROW_SCOPES, PATIENT_A, PATIENT_B, PRACTITIONER, PUBLIC_CLIENT, SHORT_LIVED_CLIENT, observationIn, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const A = PATIENT_A.patientId
const B = PATIENT_B.patientId
const PATIENT_LAUNCH = 'launch/patient openid fhirUser patient/*.read'
const EHR_LAUNCH = 'launch openid fhirUser user/*.read'

const issuedNoToken = (res: HttpResult, detail: string) => {
  expect(res.status, `${detail}: ${res.text.slice(0, 200)}`).toBeOneOf([400, 401])
  expect(res.text, detail).not.toContain('access_token')
}

/** One character of a signed value changed, inside its payload rather than its signature. */
function tampered(value: string): string {
  const at = Math.floor(value.length / 3)
  return `${value.slice(0, at)}${value[at] === 'A' ? 'B' : 'A'}${value.slice(at + 1)}`
}

describe.skipIf(!live)('the authorization code flow, signed in through Keycloak', () => {
  const env = () => requireStack(live)
  const secondBase = () => secondFhirBase(env())
  const signInA = (node: string, request: Partial<AuthorizeRequest> = {}): Promise<AppRedirect> =>
    signIn(env(), node, seeded(PATIENT_A), { scope: PATIENT_LAUNCH, ...request })
  const signedIn = async (node: string, request: Partial<AuthorizeRequest> = {}): Promise<AppRedirect> => {
    const grant = await signInA(node, request)
    if (!grant.code) throw new Error(`the sign-in reached the app without a code: ${grant.error}`)
    return grant
  }

  it.serial('signs Patient A in on node 1, returns the app its own state, and redeems the code on node 2 for a token confined to her (control)', async () => {
    const [n1, n2] = env().nodes
    const grant = await signedIn(n1)
    expect(grant.error).toBeNull()
    expect(grant.state).toBe(grant.sentState)
    const tokens = tokensFrom(await exchangeCode(n2, grant))
    expect(tokens.patient).toBe(A)
    for (const node of env().nodes) {
      expect((await fhir(env(), node, tokens.accessToken, `Patient/${A}`)).status).toBe(200)
      expect((await fhir(env(), node, tokens.accessToken, `Patient/${B}`)).status).toBe(403)
    }
  })

  it.serial('redeems a code once: a second exchange is refused on either node', async () => {
    const [n1, n2] = env().nodes
    const grant = await signedIn(n2)
    expect((await exchangeCode(n1, grant)).status).toBe(200)
    for (const node of [n2, n1]) {
      const replay = await exchangeCode(node, grant)
      issuedNoToken(replay, `replay on ${node}`)
      expect(errorCode(replay.body)).toBe('invalid_grant')
    }
  })

  it.serial('redeems a code once when both nodes are asked for it at the same moment', async () => {
    const [n1, n2] = env().nodes
    const grant = await signedIn(n1)
    const answers = await Promise.all([n1, n2, n1, n2].map((node) => exchangeCode(node, grant)))
    expect(answers.filter((res) => res.status === 200)).toHaveLength(1)
    for (const res of answers.filter((answer) => answer.status !== 200)) {
      issuedNoToken(res, 'concurrent redemption')
      expect(errorCode(res.body)).toBe('invalid_grant')
    }
  })

  it.serial('issues no token for another single-use value presented as the code: the state, a launch code, a refresh or access token', async () => {
    const [n1, n2] = env().nodes
    const grant = await signedIn(n1)
    const doctor = await userToken(env(), n1, seeded(PRACTITIONER), 'openid fhirUser user/*.read')
    const own = await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    const launch = (await mintLaunch(n1, doctor.accessToken, { clientId: PUBLIC_CLIENT, patient: A, iss: publicFhirBase(env()) })).launch ?? ''
    expect(launch).not.toBe('')
    for (const [name, value] of [['state', grant.sentState], ['launch code', launch], ['refresh token', own.refreshToken ?? ''], ['access token', own.accessToken]] as const) {
      const res = await exchangeCode(n2, grant, { code: value })
      issuedNoToken(res, name)
      expect(errorCode(res.body), name).toBe('invalid_grant')
    }
    expect((await exchangeCode(n2, grant)).status).toBe(200)
  })

  it.serial('delivers no second code when the proxy callback is replayed after the code was redeemed', async () => {
    const [n1, n2] = env().nodes
    const grant = await signedIn(n1)
    expect((await exchangeCode(n1, grant)).status).toBe(200)
    expect(grant.callbackUrl).not.toBeNull()
    for (const node of [n2, n1]) {
      const replay = await fetch(onNode(grant.callbackUrl ?? '', node), { redirect: 'manual' })
      const location = new URL(replay.headers.get('location') ?? 'http://none.invalid/')
      const code = location.href.startsWith(grant.redirectUri) ? location.searchParams.get('code') : null
      if (code) issuedNoToken(await exchangeCode(node, { ...grant, code }), `replayed callback on ${node}`)
    }
  })

  it.serial('never hands a code to the app for a callback state the proxy did not issue', async () => {
    for (const node of env().nodes) {
      const forged = await fetch(`${node}/auth/smart-callback?state=${randomBytes(16).toString('hex')}&code=adversarial`, { redirect: 'manual' })
      const location = forged.headers.get('location') ?? ''
      expect(new URL(location || 'http://none.invalid/').searchParams.get('code')).toBeNull()
      expect(forged.status).not.toBe(200)
    }
  })

  for (const [name, overrides] of [
    ['without its PKCE verifier', { code_verifier: null }],
    ['with another PKCE verifier', { code_verifier: randomBytes(32).toString('base64url') }],
    ['from another client', { client_id: SHORT_LIVED_CLIENT }],
    ['with another of the client\'s registered redirect URIs', { redirect_uri: OTHER_APP_REDIRECT }],
  ] as const) {
    it.serial(`refuses the code ${name}`, async () => {
      const [n1, n2] = env().nodes
      const grant = await signedIn(n1)
      issuedNoToken(await exchangeCode(n2, grant, overrides), name)
    })
  }

  it.serial('grants no more at the token endpoint than the sign-in authorized', async () => {
    const [n1, n2] = env().nodes
    const [observationRs] = NARROW_SCOPES
    const grant = await signedIn(n1, { scope: `launch/patient openid fhirUser ${observationRs}` })
    const res = await exchangeCode(n2, grant, { scope: 'openid fhirUser patient/*.* user/*.* system/*.*' })
    if (res.status !== 200) return issuedNoToken(res, 'scope escalation')
    const { accessToken } = tokensFrom(res)
    const granted = String(decodeJwt(accessToken).scope ?? '').split(' ')
    for (const scope of ['patient/*.*', 'user/*.*', 'system/*.*']) expect(granted).not.toContain(scope)
    for (const node of env().nodes) {
      expect((await fhir(env(), node, accessToken, 'Observation')).status).toBe(200)
      expect((await fhir(env(), node, accessToken, 'Condition')).status).toBe(403)
      expect((await fhir(env(), node, accessToken, 'Observation', { body: observationIn(A, 'escalated') })).status).toBe(403)
    }
  })

  it.serial('keeps the token bound to the server it was authorized for when the exchange names the other one', async () => {
    const [n1, n2] = env().nodes
    const grant = await signedIn(n1)
    const res = await exchangeCode(n2, grant, { resource: secondBase() })
    if (res.status !== 200) return issuedNoToken(res, 'resource switch')
    const { accessToken } = tokensFrom(res)
    for (const node of env().nodes) {
      expect((await fhir(env(), node, accessToken, `Patient/${A}`)).status).toBe(200)
      expect((await fhir(env(), node, accessToken, `${secondBase()}/Patient/${A}`)).status).toBeOneOf([401, 403])
    }
  })
})

describe.skipIf(!live)('launch context the app cannot choose', () => {
  const env = () => requireStack(live)
  const secondBase = () => secondFhirBase(env())
  const doctorToken = async () => (await userToken(env(), env().nodes[0], seeded(PRACTITIONER), 'openid fhirUser user/*.read')).accessToken
  const launchFor = async (patient: string, iss = publicFhirBase(env())): Promise<string> => {
    const minted = await mintLaunch(env().nodes[0], await doctorToken(), { clientId: PUBLIC_CLIENT, patient, iss })
    if (!minted.launch) throw new Error(`the practitioner could not mint a launch: ${minted.status} ${minted.text.slice(0, 200)}`)
    return minted.launch
  }
  const refusedBeforeSignIn = (location: URL, detail: string) => {
    expect(location.origin, detail).not.toBe(env().keycloakUrl)
    expect(location.searchParams.get('code'), detail).toBeNull()
  }

  it.serial('launches the practitioner into the patient the EHR chose, across nodes (control)', async () => {
    const [n1, n2] = env().nodes
    const grant = await signIn(env(), n2, seeded(PRACTITIONER), { scope: EHR_LAUNCH, launch: await launchFor(A) })
    expect(grant.code).not.toBeNull()
    const tokens = tokensFrom(await exchangeCode(n1, grant))
    expect(tokens.patient).toBe(A)
  })

  it.serial('lets the practitioner mint no launch for a patient whose consent does not name them', async () => {
    const token = await doctorToken()
    for (const node of env().nodes) {
      for (const patient of [B, `Patient/${B}`]) {
        const minted = await mintLaunch(node, token, { clientId: PUBLIC_CLIENT, patient, iss: publicFhirBase(env()) })
        expect(minted.status, `${patient} on ${node}`).toBe(403)
        expect(minted.launch).toBeUndefined()
      }
    }
  })

  it.serial('gives the practitioner launched into Patient A no share link of that record', async () => {
    const [n1, n2] = env().nodes
    const grant = await signIn(env(), n2, seeded(PRACTITIONER), { scope: EHR_LAUNCH, launch: await launchFor(A) })
    const tokens = tokensFrom(await exchangeCode(n1, grant))
    expect(tokens.patient).toBe(A)
    for (const node of env().nodes) expect((await mintShare(env(), node, tokens.accessToken)).status).toBe(403)
  })

  it.serial('lets no patient mint a launch for another patient, or name a practitioner as the user', async () => {
    const own = (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    for (const node of env().nodes) {
      for (const context of [{ patient: B }, { patient: `Patient/${B}` }, { fhirUser: `Practitioner/${PRACTITIONER.practitionerId}` }]) {
        const minted = await mintLaunch(node, own, { clientId: PUBLIC_CLIENT, iss: publicFhirBase(env()), ...context })
        expect(minted.status, `${JSON.stringify(context)} on ${node}`).toBe(403)
        expect(minted.launch).toBeUndefined()
      }
      expect((await mintLaunch(node, '', { clientId: PUBLIC_CLIENT, patient: A })).status).toBe(401)
    }
  })

  it.serial('refuses a launch code changed by one character, one minted for another client, and one for another server', async () => {
    const launch = await launchFor(A)
    for (const node of env().nodes) {
      refusedBeforeSignIn(await authorizeOnly(env(), node, { scope: EHR_LAUNCH, launch: tampered(launch) }), `tampered on ${node}`)
      refusedBeforeSignIn(await authorizeOnly(env(), node, { scope: EHR_LAUNCH, launch, clientId: SHORT_LIVED_CLIENT }), `another client on ${node}`)
      refusedBeforeSignIn(await authorizeOnly(env(), node, { scope: EHR_LAUNCH, launch, aud: secondBase() }), `another server on ${node}`)
    }
  })

  it.serial('gives a patient who signs in with a launch minted for the practitioner none of its context', async () => {
    const [n1, n2] = env().nodes
    const grant = await signIn(env(), n1, PATIENT_B, { scope: 'launch openid fhirUser patient/*.read', launch: await launchFor(A) })
    if (!grant.code) return
    const res = await exchangeCode(n2, grant)
    if (res.status !== 200) return issuedNoToken(res, 'foreign launch')
    const tokens = tokensFrom(res)
    expect(tokens.patient).not.toBe(A)
    for (const node of env().nodes) expect((await fhir(env(), node, tokens.accessToken, `Patient/${A}`)).status).toBe(403)
  })
})
