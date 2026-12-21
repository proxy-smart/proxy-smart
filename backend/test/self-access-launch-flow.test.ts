// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { randomUUID } from 'crypto'
import {
  handleAuthorize,
  handleCallback,
  handleIdentitySelect,
  signLaunchCode,
  toLaunchCodeOptions,
  type IdentityCandidate,
} from '@proxy-smart/auth'
import { TEST_BASE_URL, TEST_CLIENT_ID, makeAuthorizeDeps, makeAuthorizeParams, makeCallbackDeps, reachesIdp, redirectOf, testProxyConfig } from '@proxy-smart/auth/testing'
import { signTestToken } from './helpers/jwt-test-keys'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { fakeKcAdmin } from './helpers/keycloak-admin'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch'
import { makeConsentConfig } from './helpers/consent'

mockFhirServerStore({ getAllServers: async () => [] })

const { autoResolvePatient } = await import('../src/lib/kc-session-resolver')
const { applyLaunchContext } = await import('../src/routes/auth/oauth/token-launch-context')
const { smartStore } = await import('../src/routes/auth/smart-proxy-setup')
const { checkConsent } = await import('../src/lib/consent/consent-service')

const AUD = `${TEST_BASE_URL}/proxy/hapi/R4`
const READ = 'launch/patient patient/ImagingStudy.rs'
const SAM = 'b0f38a5d-0000-4000-8000-000000000001'
const OTHER_ACCOUNT = 'c1e2d3f4-0000-4000-8000-000000000002'
const SESSION_STATE = 'kc-session-state-1'
const ORIGINAL_FETCH = globalThis.fetch

function keycloakWithUser(fhirUser: string) {
  const fake = fakeKcAdmin({ clients: [{ id: 'kc-client-1', clientId: TEST_CLIENT_ID }] })
  fake.admin.clients.listSessions = async () => [{ id: SESSION_STATE, userId: SAM }]
  fake.admin.users.findOne = async (query) => (query?.id === SAM ? { id: SAM, attributes: { fhirUser: [fhirUser] } } : undefined)
  return fake.admin
}

interface Launch {
  fhirUser?: string
  scope?: string
  launch?: string
  identities?: IdentityCandidate[]
  choose?: string
}

/** Authorize, the IdP callback with the account's fhirUser read from Keycloak, any picker, then the client's code. */
async function signIn({ fhirUser = 'Patient/sam-example', scope = READ, launch, identities, choose }: Launch) {
  const admin = keycloakWithUser(fhirUser)
  const code = `kc-${randomUUID()}`
  const started = await handleAuthorize(makeAuthorizeParams({ scope, state: randomUUID(), aud: AUD, ...(launch && { launch }) }), makeAuthorizeDeps(smartStore))
  expect(reachesIdp(started.result)).toBe(true)
  const deps = makeCallbackDeps(smartStore, {
    autoResolvePatient: (session, params) => autoResolvePatient(session, params, async () => admin),
    ...(identities && { resolveIdentities: async () => identities }),
  })
  const callback = await handleCallback({ state: started.sessionKey, code, session_state: SESSION_STATE }, deps)
  const result = choose
    ? await handleIdentitySelect({ session: started.sessionKey, code, identity: choose }, deps)
    : callback.result
  expect(redirectOf(result).searchParams.get('code')).toBe(code)
  return code
}

/** The token endpoint for that code, then the FHIR request's consent check, as the token's subject. */
async function readImagingAs(code: string, sub: string) {
  const jti = randomUUID()
  const accessToken = signTestToken({ sub, azp: TEST_CLIENT_ID, extra: { jti, scope: READ } })
  const response: Record<string, unknown> = { access_token: accessToken, scope: READ }
  await applyLaunchContext(response, { accessToken, clientId: TEST_CLIENT_ID, redirectUri: makeAuthorizeParams().redirect_uri, code, sessionAud: AUD })
  const payload = { sub, azp: TEST_CLIENT_ID, jti, scope: READ }
  const consent = await checkConsent(payload, 'hapi', AUD, 'ImagingStudy', 'GET', `Bearer ${accessToken}`, makeConsentConfig({ cacheTtl: 0 }))
  return { response, consent }
}

const patientIdentity = (id: string): IdentityCandidate => ({ reference: `Patient/${id}`, resourceType: 'Patient' })

describe('self-access after a real launch whose app asked for no fhirUser', () => {
  beforeEach(() => {
    globalThis.fetch = fakeFetch(() => jsonResponse({ resourceType: 'Bundle', entry: [] }))
  })
  afterEach(() => { globalThis.fetch = ORIGINAL_FETCH })

  it('reads their own record after a standalone patient launch', async () => {
    const { response, consent } = await readImagingAs(await signIn({}), SAM)
    expect(response.patient).toBe('sam-example')
    expect(response.fhirUser).toBeUndefined()
    expect(consent.decision).toBe('permit')
    expect(consent.reason).toContain('own record')
  })

  it('reads their own record after an EHR launch for them', async () => {
    const launch = signLaunchCode(
      { patient: 'sam-example', fhirUser: 'Patient/sam-example', sub: SAM, clientId: TEST_CLIENT_ID, fhirBase: AUD },
      toLaunchCodeOptions(testProxyConfig()),
    )
    const { consent } = await readImagingAs(await signIn({ launch, scope: 'launch patient/ImagingStudy.rs' }), SAM)
    expect(consent.decision).toBe('permit')
  })

  it('reads their own record when their account names a Person that links to one Patient', async () => {
    const code = await signIn({ fhirUser: 'Person/sam-person', identities: [patientIdentity('sam-example')] })
    const { response, consent } = await readImagingAs(code, SAM)
    expect(response.patient).toBe('sam-example')
    expect(consent.decision).toBe('permit')
  })

  it('reads the record they chose in the identity picker', async () => {
    const code = await signIn({
      fhirUser: 'Person/sam-person',
      identities: [patientIdentity('sam-example'), patientIdentity('sam-child')],
      choose: 'Patient/sam-example',
    })
    const { response, consent } = await readImagingAs(code, SAM)
    expect(response.patient).toBe('sam-example')
    expect(consent.decision).toBe('permit')
  })

  it('records no identity for a token issued to another account', async () => {
    const { consent } = await readImagingAs(await signIn({}), OTHER_ACCOUNT)
    expect(consent.decision).toBe('deny')
  })
})
