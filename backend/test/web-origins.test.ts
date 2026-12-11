// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { validateCreateRequest } from '../src/routes/admin/smart-apps/create-representation'
import { validateUpdateRequest } from '../src/routes/admin/smart-apps/update-representation'
import { buildDcrClient } from '../src/routes/auth/dcr-client'
import { invalidWebOrigins, webOriginsRejection } from '../src/lib/web-origins'
import type { ClientRegistrationSettingsType } from '../src/schemas'

const base = { clientId: 'app', name: 'App' }

describe('web origins an admin may register', () => {
  it('accepts http(s) origins and "+"', () => {
    for (const origins of [
      ['https://app.example.com'],
      ['http://localhost:5173', 'https://app.example.com:8443'],
      ['+'],
      [],
    ]) {
      expect(webOriginsRejection(origins)).toBeNull()
    }
  })

  it('refuses "*" and says what to register instead', () => {
    const rejection = webOriginsRejection(['https://app.example.com', '*'])
    expect(rejection).toContain('"*"')
    expect(rejection).toContain('"+"')
  })

  it('refuses anything that is not scheme, host and optional port', () => {
    for (const origin of [
      'https://*.example.com',
      'http://localhost:*',
      'https://app.example.com/',
      'https://app.example.com/path',
      'https://app.example.com?x=1',
      'ftp://files.example.com',
      'com.example.app:/callback',
      'app.example.com',
      'null',
      '',
    ]) {
      expect({ origin, rejection: webOriginsRejection([origin]) }).toEqual({ origin, rejection: expect.stringContaining(origin) })
    }
  })

  it('names the form Keycloak matches when an origin is not written that way', () => {
    expect(webOriginsRejection(['https://App.Example.com'])).toContain('https://app.example.com')
    expect(webOriginsRejection(['https://app.example.com:443'])).toContain('"https://app.example.com"')
  })

  it('applies to creating and to updating a SMART app', () => {
    expect(validateCreateRequest({ ...base, webOrigins: ['*'] })).toContain('"*"')
    expect(validateCreateRequest({ ...base, webOrigins: ['https://app.example.com'] })).toBeNull()
    expect(validateUpdateRequest({ webOrigins: ['https://app.example.com/callback'] })).toContain('https://app.example.com/callback')
    expect(validateUpdateRequest({ webOrigins: ['+'] })).toBeNull()
    expect(validateUpdateRequest({ name: 'Renamed' })).toBeNull()
  })
})

describe('web origins of a self-registered client', () => {
  const settings: ClientRegistrationSettingsType = {
    enabled: true,
    requireHttps: false,
    allowedScopes: ['openid'],
    maxClientLifetime: 0,
    requireTermsOfService: false,
    requirePrivacyPolicy: false,
    allowPublicClients: true,
    allowConfidentialClients: true,
    allowBackendServices: true,
    adminApprovalRequired: false,
    requireConsent: true,
    rateLimitPerMinute: 10,
    maxRedirectUris: 5,
    allowedRedirectUriPatterns: ['.*'],
  }

  it('are the http(s) origins of its redirect URIs, once each', () => {
    const { representation } = buildDcrClient({
      clientId: 'smart_app_1',
      registration: { via: 'dynamic-registration', tokenHash: 'hash' },
      now: 0,
      settings,
      body: { redirect_uris: ['com.example.app:/callback', 'https://app.example.com/a', 'https://app.example.com/b'] },
    })
    expect(representation.webOrigins).toEqual(['https://app.example.com'])
  })
})

describe('registered clients whose web origins the admin API would refuse', () => {
  it('lists each client and offending origin, and nothing for clean clients', () => {
    expect(invalidWebOrigins([
      { clientId: 'clean', webOrigins: ['https://app.example.com', '+'] },
      { clientId: 'open', webOrigins: ['https://app.example.com', '*'] },
      { clientId: 'loopback', webOrigins: ['http://localhost:*'] },
      { clientId: 'none' },
    ]).map(({ clientId, origin }) => ({ clientId, origin }))).toEqual([
      { clientId: 'open', origin: '*' },
      { clientId: 'loopback', origin: 'http://localhost:*' },
    ])
  })
})
