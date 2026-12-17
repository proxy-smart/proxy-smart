// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import type ClientRepresentation from '@keycloak/keycloak-admin-client/lib/defs/clientRepresentation'
import { mockLoggerModule } from './helpers/mock-logger'
import { fakeKcAdmin } from './helpers/keycloak-admin'
import { TEST_BASE_URL } from './helpers/test-env'

const PROXY_FHIR = `${TEST_BASE_URL}/proxy-smart-backend`
const server = (identifier: string, fhirVersion = 'R4') => ({
  identifier,
  name: identifier,
  url: `https://upstream.example.com/${identifier}`,
  metadata: { fhirVersion, serverName: identifier, supported: fhirVersion !== 'Unknown' },
  lastUpdated: 0,
})
const baseOf = (identifier: string, fhirVersion = 'R4') => `${PROXY_FHIR}/${identifier}/${fhirVersion}`

let registered = [server('hapi-fhir-server'), server('healthlake')]
let registryDown = false

mockLoggerModule()
mockFhirServerStore({
  getAllServers: async () => {
    if (registryDown) throw new Error('registry unreadable')
    return registered
  },
  fhirResourceUrlFor: (s: { identifier: string; metadata: { fhirVersion: string } }) => baseOf(s.identifier, s.metadata.fhirVersion),
})

const {
  ensureResourceServerClients,
  ensureResourceIndicatorsScope,
  issuesSubjectTokens,
  needsResourceIndicators,
} = await import('../src/lib/kc-system-provisioning')
const { RESOURCE_INDICATORS_SCOPE } = await import('../src/lib/smart-client-enrichment')
const { fhirServerResourceClientId, isResourceAudienceClient } = await import('../src/lib/token-audience')

const FIRST = baseOf('hapi-fhir-server')
const SECOND = baseOf('healthlake')
const SECOND_CLIENT = fhirServerResourceClientId('healthlake')

const realm = (...extra: ClientRepresentation[]): ClientRepresentation[] => [
  { id: 'kc-fhir', clientId: 'fhir-resource-server', enabled: true, attributes: { resource_url: FIRST } },
  { id: 'kc-mcp', clientId: 'mcp-resource-server', enabled: true, attributes: { resource_url: `${TEST_BASE_URL}/mcp` } },
  ...extra,
]

describe('a resource client for every registered FHIR server', () => {
  it.serial('creates one for a second server, holding its proxy FHIR base as resource_url', async () => {
    registered = [server('hapi-fhir-server'), server('healthlake')]
    const fake = fakeKcAdmin({ clients: realm() })

    await ensureResourceServerClients(fake.admin)

    expect(fake.created).toHaveLength(1)
    expect(fake.created[0]).toMatchObject({
      clientId: SECOND_CLIENT,
      enabled: true,
      standardFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
      attributes: { resource_url: SECOND },
    })
  })

  it.serial('leaves fhir-resource-server and its resource_url untouched', async () => {
    registered = [server('hapi-fhir-server'), server('healthlake')]
    const fake = fakeKcAdmin({ clients: realm() })

    await ensureResourceServerClients(fake.admin)

    expect(fake.updated.map((u) => u.id)).not.toContain('kc-fhir')
    expect(fake.deleted).not.toContain('kc-fhir')
    expect(fake.created.map((c): unknown => c.attributes?.resource_url)).not.toContain(FIRST)
  })

  it.serial('corrects the resource_url of a server whose FHIR version changed', async () => {
    registered = [server('hapi-fhir-server'), server('healthlake', 'R5')]
    const fake = fakeKcAdmin({
      clients: realm({ id: 'kc-second', clientId: SECOND_CLIENT, enabled: true, attributes: { resource_url: SECOND } }),
    })

    await ensureResourceServerClients(fake.admin)

    expect(fake.created).toHaveLength(0)
    expect(fake.updated).toHaveLength(1)
    expect(fake.updated[0]).toMatchObject({ id: 'kc-second', payload: { attributes: { resource_url: baseOf('healthlake', 'R5') } } })
  })

  it.serial('removes the client and its audience mapper once its server is deleted', async () => {
    registered = [server('hapi-fhir-server')]
    const retired = fhirServerResourceClientId('retired')
    const fake = fakeKcAdmin({
      clients: realm({ id: 'kc-retired', clientId: retired, enabled: true, attributes: { resource_url: baseOf('retired') } }),
      realmScopes: [{
        id: 'scope-ri',
        name: RESOURCE_INDICATORS_SCOPE,
        protocolMappers: [{ id: 'm-retired', name: `${retired}-audience` }],
      }],
    })

    await ensureResourceServerClients(fake.admin)

    expect(fake.deleted).toEqual(['kc-retired'])
    expect(fake.removedMappers).toEqual([{ scopeId: 'scope-ri', mapperId: 'm-retired' }])
  })

  it.serial('keeps the client of a server whose metadata is unknown for now', async () => {
    registered = [server('hapi-fhir-server'), server('healthlake', 'Unknown')]
    const fake = fakeKcAdmin({
      clients: realm({ id: 'kc-second', clientId: SECOND_CLIENT, enabled: true, attributes: { resource_url: SECOND } }),
    })

    await ensureResourceServerClients(fake.admin)

    expect(fake.created).toHaveLength(0)
    expect(fake.updated).toHaveLength(0)
    expect(fake.deleted).toHaveLength(0)
  })

  it.serial('deletes nothing when the FHIR server registry cannot be read', async () => {
    registryDown = true
    const fake = fakeKcAdmin({
      clients: realm({ id: 'kc-second', clientId: SECOND_CLIENT, enabled: true, attributes: { resource_url: SECOND } }),
    })

    try {
      await ensureResourceServerClients(fake.admin)
    } finally {
      registryDown = false
    }

    expect(fake.deleted).toHaveLength(0)
  })

  it.serial('creates none for a server whose base another client already holds', async () => {
    registered = [server('hapi-fhir-server')]
    const fake = fakeKcAdmin({ clients: realm() })

    await ensureResourceServerClients(fake.admin)

    expect(fake.created).toHaveLength(0)
  })

  it.serial('maps each such client as an audience of the resource-indicators scope', async () => {
    const fake = fakeKcAdmin({
      clients: realm({ id: 'kc-second', clientId: SECOND_CLIENT, enabled: true, attributes: { resource_url: SECOND } }),
      realmScopes: [{
        id: 'scope-ri',
        name: RESOURCE_INDICATORS_SCOPE,
        attributes: { 'include.in.token.scope': 'false', 'display.on.consent.screen': 'false' },
        protocolMappers: [
          { name: 'fhir-resource-server-audience', protocolMapper: 'oidc-audience-mapper', config: { 'included.client.audience': 'fhir-resource-server' } },
          { name: 'mcp-resource-server-audience', protocolMapper: 'oidc-audience-mapper', config: { 'included.client.audience': 'mcp-resource-server' } },
        ],
      }],
    })

    await ensureResourceIndicatorsScope(fake.admin)

    expect(fake.addedMappers.map((m) => m.name)).toContain(`${SECOND_CLIENT}-audience`)
  })

  it.serial('treats such a client as a resource audience, never as a requester', () => {
    const client = { id: 'kc-second', clientId: SECOND_CLIENT, attributes: { resource_url: SECOND, client_type: 'backend-service' } }
    expect(isResourceAudienceClient(SECOND_CLIENT)).toBe(true)
    expect(needsResourceIndicators(client)).toBe(false)
    expect(issuesSubjectTokens(client)).toBe(false)
  })
})
