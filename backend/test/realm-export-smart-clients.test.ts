// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { DEFAULT_CALLBACK_PATH } from '@proxy-smart/auth'
import { readRealmExport, realmExportPaths, realmExportLabel } from './helpers/realm-exports'

const BACKEND_SERVICE_MAX_LIFESPAN = 300

const originOf = (uri: string): string | null => {
  if (!URL.canParse(uri.replace(/\*$/, ''))) return null
  return new URL(uri.replace(/\*$/, '')).origin
}

for (const path of realmExportPaths()) {
  describe(`SMART client defaults in ${realmExportLabel(path)}`, () => {
    const clients = readRealmExport(path).clients ?? []

    it('requires S256 PKCE on every public client that runs the authorization code flow', () => {
      const missing = clients
        .filter((client) => client.publicClient && client.standardFlowEnabled !== false)
        .filter((client) => client.attributes?.['pkce.code.challenge.method'] !== 'S256')
        .map((client) => client.clientId)
      expect(missing).toEqual([])
    })

    it('keeps asymmetric backend-service tokens within 300 seconds', () => {
      const tooLong = clients
        .filter((client) => client.serviceAccountsEnabled && client.clientAuthenticatorType === 'federated-jwt')
        .filter((client) => Number(client.attributes?.['access.token.lifespan'] ?? Infinity) > BACKEND_SERVICE_MAX_LIFESPAN)
        .map((client) => client.clientId)
      expect(tooLong).toEqual([])
    })

    it('limits redirect URIs on the proxy origins to named paths', () => {
      const proxyOrigins = new Set(clients
        .flatMap((client) => client.redirectUris ?? [])
        .filter((uri) => uri.startsWith('https://') && uri.endsWith(DEFAULT_CALLBACK_PATH))
        .map(originOf))
      const wholeOrigin = clients.flatMap((client) => (client.redirectUris ?? [])
        .filter((uri) => uri.endsWith('*') && proxyOrigins.has(originOf(uri)) && new URL(uri.replace(/\*$/, '')).pathname === '/')
        .map((uri) => `${client.clientId} ${uri}`))
      expect(wholeOrigin).toEqual([])
    })
  })
}
