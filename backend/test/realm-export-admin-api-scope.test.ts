// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Keycloak 26.8.2 answers 401 to Admin API tokens without the kc-admin-api audience. An import resolves
// client scope references before Keycloak adds its built-in scope, so each export must define it.
import { describe, it, expect } from 'bun:test'
import { readRealmExport, realmExportPaths, realmExportLabel, type RealmExport } from './helpers/realm-exports'

const SCOPE = 'kc-admin-api'
const ADMIN_API_CLIENTS = ['admin-service', 'admin-ui']

const EXPORTS = realmExportPaths().map((path): [string, RealmExport] => [realmExportLabel(path), readRealmExport(path)])

describe.each(EXPORTS)('%s', (_label, realm) => {
  it(`defines ${SCOPE} with the Admin API audience mapper`, () => {
    const scope = realm.clientScopes?.find((s) => s.name === SCOPE)
    expect(scope?.protocol).toBe('openid-connect')
    expect(scope?.protocolMappers?.map((m) => m.protocolMapper)).toContain('oidc-admin-api-audience-mapper')
  })

  it.each(ADMIN_API_CLIENTS)(`gives %s ${SCOPE} as a default client scope`, (clientId) => {
    const client = realm.clients?.find((c) => c.clientId === clientId)
    expect(client).toBeDefined()
    expect(client?.defaultClientScopes).toContain(SCOPE)
  })
})
