// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose'
import { createHealthLakeAuthorizer, resourceScopes } from './authorizer'
import { healthLakeIdentityProvider } from './identity-provider'
import { requireRecord } from '@proxy-smart/guards'

const BASE = 'https://api.example.com/proxy-smart-backend/hapi-fhir-server/R4'
const ISSUER = 'https://api.example.com/auth/realms/main'
const JWKS_URI = `${ISSUER}/protocol/openid-connect/certs`
const DATASTORE = 'https://healthlake.us-east-1.amazonaws.com/datastore/abc123/r4/'
const ROLE = 'arn:aws:iam::123456789012:role/healthlake-smart'

let privateKey: CryptoKey
let jwk: JWK

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  privateKey = pair.privateKey
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' }
})

function proxySmart(issuer = ISSUER): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url === `${BASE}/.well-known/smart-configuration`) {
      return Response.json({
        issuer, jwks_uri: JWKS_URI, authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
        token_endpoint: `${ISSUER}/protocol/openid-connect/token`, capabilities: ['launch-ehr', 'client-public'],
        code_challenge_methods_supported: ['S256'], response_types_supported: ['code'], registration_endpoint: `${ISSUER}/register`,
      })
    }
    if (url === JWKS_URI) return Response.json({ keys: [jwk] })
    return new Response('not found', { status: 404 })
  }) as typeof fetch
}

async function token(claims: Record<string, unknown>, issuer = ISSUER, expiresIn = '5m'): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setSubject('user-1')
    .setIssuedAt().setExpirationTime(expiresIn).sign(privateKey)
}

const authorizer = (overrides: Partial<Parameters<typeof createHealthLakeAuthorizer>[0]> = {}) =>
  createHealthLakeAuthorizer({ fhirBaseUrl: BASE, roleArn: ROLE, fetchFn: proxySmart(), ...overrides })

describe('HealthLake token validation for Proxy Smart tokens', () => {
  test('a valid token is authorized with its resource scopes, for the data store HealthLake named', async () => {
    const answer = await authorizer()({ datastoreEndpoint: DATASTORE, operationName: 'Read', bearerToken: await token({ scope: 'openid fhirUser patient/Observation.rs launch/patient' }) })
    expect('authPayload' in answer && answer.authPayload).toMatchObject({
      iss: ISSUER, aud: DATASTORE, isAuthorized: true, uid: 'user-1', scope: 'patient/Observation.rs',
    })
    expect('iamRoleARN' in answer && answer.iamRoleARN).toBe(ROLE)
  })

  test('accepts the token with or without its Bearer prefix', async () => {
    const answer = await authorizer()({ datastoreEndpoint: DATASTORE, bearerToken: `Bearer ${await token({ scope: 'system/*.read' })}` })
    expect('authPayload' in answer && answer.authPayload.isAuthorized).toBe(true)
  })

  test('refuses a token from another issuer, an expired one, and one without resource scopes', async () => {
    const refuse = authorizer()
    for (const bearerToken of [
      await token({ scope: 'patient/*.read' }, 'https://evil.example.com'),
      await token({ scope: 'patient/*.read' }, ISSUER, '-5m'),
      await token({ scope: 'openid profile fhirUser' }),
    ]) {
      const answer = await refuse({ datastoreEndpoint: DATASTORE, bearerToken })
      expect('authPayload' in answer && answer.authPayload.isAuthorized).toBe(false)
    }
  })

  test('refuses a token signed by a key Proxy Smart does not publish', async () => {
    const other = await generateKeyPair('RS256')
    const forged = await new SignJWT({ scope: 'system/*.*' }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER)
      .setIssuedAt().setExpirationTime('5m').sign(other.privateKey)
    const answer = await authorizer()({ datastoreEndpoint: DATASTORE, bearerToken: forged })
    expect('authPayload' in answer && answer.authPayload.isAuthorized).toBe(false)
  })

  test('answers only for the data stores it is configured for', async () => {
    const scoped = authorizer({ datastoreEndpoints: [DATASTORE] })
    const bearerToken = await token({ scope: 'patient/*.read' })
    const other = await scoped({ datastoreEndpoint: 'https://healthlake.us-east-1.amazonaws.com/datastore/zzz/r4/', bearerToken })
    expect('authPayload' in other && other.authPayload.isAuthorized).toBe(false)
    const own = await scoped({ datastoreEndpoint: DATASTORE.replace(/\/$/, ''), bearerToken })
    expect('authPayload' in own && own.authPayload.isAuthorized).toBe(true)
  })

  test('with an audience configured, a token for another resource is refused', async () => {
    const bound = authorizer({ audience: BASE })
    const wrong = await bound({ datastoreEndpoint: DATASTORE, bearerToken: await token({ scope: 'patient/*.read', aud: 'https://scribe.example.com/mcp' }) })
    expect('authPayload' in wrong && wrong.authPayload.isAuthorized).toBe(false)
    const right = await bound({ datastoreEndpoint: DATASTORE, bearerToken: await token({ scope: 'patient/*.read', aud: BASE }) })
    expect('authPayload' in right && right.authPayload.isAuthorized).toBe(true)
  })

  test('a malformed event gets the empty answer HealthLake treats as refused', async () => {
    expect(await authorizer()({ operationName: 'Read' })).toEqual({})
  })

  test('follows Proxy Smart when its issuer moves, once the discovered one expires', async () => {
    let now = 0
    let issuer = ISSUER
    const fetchFn = (async (input: RequestInfo | URL) => proxySmart(issuer)(input)) as typeof fetch
    const moving = authorizer({ fetchFn, now: () => now })
    expect(await moving({ datastoreEndpoint: DATASTORE, bearerToken: await token({ scope: 'patient/*.read' }) }))
      .toMatchObject({ authPayload: { isAuthorized: true } })
    issuer = 'https://api.example.com/auth/realms/renamed'
    now = 11 * 60_000
    const answer = await moving({ datastoreEndpoint: DATASTORE, bearerToken: await token({ scope: 'patient/*.read' }, issuer) })
    expect('authPayload' in answer && answer.authPayload).toMatchObject({ isAuthorized: true, iss: issuer })
  })
})

describe('priming', () => {
  test('after prime, a request is verified without another network call', async () => {
    const calls: string[] = []
    const base = proxySmart()
    const fetchFn = (async (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input))
      return base(input)
    }) as typeof fetch
    const primed = authorizer({ fetchFn })
    await primed.prime()
    expect(calls).toEqual([`${BASE}/.well-known/smart-configuration`, JWKS_URI])
    const answer = await primed({ datastoreEndpoint: DATASTORE, bearerToken: await token({ scope: 'patient/*.read' }) })
    expect('authPayload' in answer && answer.authPayload.isAuthorized).toBe(true)
    expect(calls).toHaveLength(2)
  })
})

describe('resource scopes', () => {
  test('keeps SMART v1 and v2 resource scopes, with v2.2 filters, and drops the rest', () => {
    expect(resourceScopes('openid fhirUser launch/patient patient/Observation.read user/*.cruds system/Patient.rs?active=true offline_access'))
      .toEqual(['patient/Observation.read', 'user/*.cruds', 'system/Patient.rs?active=true'])
    expect(resourceScopes(undefined)).toEqual([])
  })
})

describe('identity provider configuration', () => {
  test('points the data store at Proxy Smart, from its published SMART configuration', async () => {
    const config = await healthLakeIdentityProvider(BASE, 'arn:aws:lambda:us-east-1:123456789012:function:validate', { fetchFn: proxySmart() })
    expect(config).toMatchObject({ AuthorizationStrategy: 'SMART_ON_FHIR', FineGrainedAuthorizationEnabled: true })
    const metadata = requireRecord(JSON.parse(config.Metadata), 'Metadata')
    expect(metadata).toMatchObject({
      issuer: ISSUER, jwks_uri: JWKS_URI, token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
      code_challenge_methods_supported: ['S256'], response_types_supported: ['code'], registration_endpoint: `${ISSUER}/register`,
    })
    expect(metadata.capabilities).toEqual(['launch-ehr', 'client-public', 'permission-v2'])
  })

  test('carries the app state endpoint SMART lists under associated_endpoints, or drops the capability without one', async () => {
    const withState = (associated: unknown) => (async (_input: RequestInfo | URL) => {
      return Response.json({
        issuer: ISSUER, jwks_uri: JWKS_URI, authorization_endpoint: 'https://a/authorize', token_endpoint: 'https://a/token',
        code_challenge_methods_supported: ['S256'], capabilities: ['launch-ehr', 'smart-app-state'],
        ...(associated === undefined ? {} : { associated_endpoints: associated }),
      })
    }) as typeof fetch
    const listed = requireRecord(JSON.parse((await healthLakeIdentityProvider(BASE, 'arn:x', { fetchFn: withState([{ url: 'https://api.example.com/app-state', capabilities: ['smart-app-state'] }]) })).Metadata), 'Metadata')
    expect(listed.smart_app_state_endpoint).toBe('https://api.example.com/app-state')
    expect(listed.capabilities).toContain('smart-app-state')
    const unlisted = requireRecord(JSON.parse((await healthLakeIdentityProvider(BASE, 'arn:x', { fetchFn: withState(undefined) })).Metadata), 'Metadata')
    expect(unlisted.smart_app_state_endpoint).toBeUndefined()
    expect(unlisted.capabilities).not.toContain('smart-app-state')
  })

  test('v1 only, when asked', async () => {
    const config = await healthLakeIdentityProvider(BASE, 'arn:aws:lambda:us-east-1:123456789012:function:validate', { v2: false, fetchFn: proxySmart() })
    expect(config.AuthorizationStrategy).toBe('SMART_ON_FHIR_V1')
    expect(requireRecord(JSON.parse(config.Metadata), 'Metadata').capabilities).not.toContain('permission-v2')
  })
})
