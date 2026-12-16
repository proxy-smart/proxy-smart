// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeEach } from 'bun:test'
import type ClientRepresentation from '@keycloak/keycloak-admin-client/lib/defs/clientRepresentation'
import { mockLoggerModule } from './helpers/mock-logger'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { TEST_BASE_URL, formRequest, useTestEnv } from './helpers/test-env'
import { jsonResponse, readJson, stubKeycloakEndpoint } from './helpers/fake-fetch'
import { claimsOrTestUser, mockAuthRouteModules, signRealmToken } from './helpers/oauth-routes'

const FIRST = `${TEST_BASE_URL}/proxy-smart-backend/hapi-fhir-server/R4`
const SECOND = `${TEST_BASE_URL}/proxy-smart-backend/healthlake/R4`
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange'
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'

mockLoggerModule()
mockAuthRouteModules({ validateToken: async (token) => claimsOrTestUser(token) })

const { syncFhirResourceClients } = await import('../src/lib/fhir-resource-clients')

const existing: ClientRepresentation[] = [
  { id: 'kc-fhir', clientId: 'fhir-resource-server', enabled: true, attributes: { resource_url: FIRST } },
  { id: 'kc-mcp', clientId: 'mcp-resource-server', enabled: true, attributes: { resource_url: `${TEST_BASE_URL}/mcp` } },
]
const provisioning = fakeKcAdmin({ clients: existing })
await syncFhirResourceClients(provisioning.admin, [
  { identifier: 'hapi-fhir-server', resourceUrl: FIRST },
  { identifier: 'healthlake', resourceUrl: SECOND },
])
const realmClients = [...existing, ...provisioning.created]
const secondClient = provisioning.created[0]?.clientId ?? ''

mockKcAdminFactory(async () => ({ clients: { find: async () => realmClients } }))

const keycloak = stubKeycloakEndpoint('token', () => jsonResponse({
  access_token: signRealmToken({ sub: 'svc', aud: 'account' }),
  token_type: 'Bearer',
  expires_in: 300,
}))

const { authRoutes } = await import('../src/routes/auth')
const { fhirAudienceBinding } = await import('../src/lib/fhir-audience-binding')
const { createResourceAudienceResolver, adminResourceClientSource } = await import('../src/lib/resource-audience')

const requestToken = (form: Record<string, string>) => authRoutes.handle(formRequest('/auth/token', form))
const forwarded = () => keycloak.last().params
const resolver = createResourceAudienceResolver(adminResourceClientSource(async () => provisioning.admin))
provisioning.admin.clients.find = async () => realmClients

describe('a second FHIR server gets its own resource indicator', () => {
  useTestEnv()

  beforeEach(() => {
    keycloak.reset()
  })

  it.serial('provisions exactly one new resource client, for the second server', () => {
    expect(provisioning.created).toHaveLength(1)
    expect(provisioning.created[0]?.attributes?.resource_url).toBe(SECOND)
  })

  it.serial('client_credentials with resource=<second base> is forwarded instead of answered invalid_target', async () => {
    const response = await requestToken({ grant_type: 'client_credentials', client_id: 'svc', client_secret: 's', resource: SECOND })

    expect(response.status).toBe(200)
    expect(forwarded().get('resource')).toBe(SECOND)
  })

  it.serial('client_credentials without resource still binds to the first server', async () => {
    await requestToken({ grant_type: 'client_credentials', client_id: 'svc', client_secret: 's' })

    expect(forwarded().get('resource')).toBe(FIRST)
  })

  it.serial('token exchange with resource=<second base> names the second server resource client as audience', async () => {
    await requestToken({
      grant_type: TOKEN_EXCHANGE,
      subject_token: 'access-token-xyz',
      subject_token_type: ACCESS_TOKEN_TYPE,
      client_id: 'exchange-client',
      client_secret: 'sec',
      resource: SECOND,
    })

    expect(forwarded().get('audience')).toBe(secondClient)
  })

  it.serial('audience binding accepts a token narrowed to the second server only on that server', async () => {
    expect((await fhirAudienceBinding([SECOND], [SECOND], resolver)).bound).toBe(true)
    expect((await fhirAudienceBinding([SECOND], [FIRST], resolver)).bound).toBe(false)
    expect((await fhirAudienceBinding([secondClient], [SECOND], resolver)).bound).toBe(true)
    expect((await fhirAudienceBinding([secondClient], [FIRST], resolver)).bound).toBe(false)
    expect((await fhirAudienceBinding(['fhir-resource-server'], [SECOND], resolver)).bound).toBe(false)
  })

  it.serial('audience binding refuses a token naming both servers resource clients, since it was not narrowed', async () => {
    const binding = await fhirAudienceBinding(['fhir-resource-server', secondClient], [FIRST], resolver)
    expect(binding.bound).toBe(false)
  })

  it.serial('an unregistered resource is still invalid_target', async () => {
    const response = await requestToken({ grant_type: 'client_credentials', client_id: 'svc', client_secret: 's', resource: 'https://unknown.example.com/fhir' })

    expect(response.status).toBe(400)
    expect((await readJson(response)).error).toBe('invalid_target')
  })
})
