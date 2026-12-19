// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { AdminApiHealth } from '../src/lib/keycloak-admin-health'
import { ADMIN_API_OUTCOME_FRESH_MS, adminApiStatus, circuitsAmong, deriveOverall, keycloakStatusFrom } from '../src/lib/system-status'

describe('deriveOverall', () => {
  it('is unhealthy when Keycloak is, since sign-in cannot work', () => {
    expect(deriveOverall('healthy', 'unhealthy')).toBe('unhealthy')
    expect(deriveOverall('not_configured', 'unhealthy')).toBe('unhealthy')
  })

  it('is degraded for a partial outage', () => {
    expect(deriveOverall('degraded', 'healthy')).toBe('degraded')
    expect(deriveOverall('unhealthy', 'healthy')).toBe('degraded')
    expect(deriveOverall('healthy', 'degraded')).toBe('degraded')
  })

  it('is healthy when every configured subsystem is', () => {
    expect(deriveOverall('healthy', 'healthy')).toBe('healthy')
    expect(deriveOverall('not_configured', 'not_configured')).toBe('healthy')
  })

  it('is degraded while an upstream circuit is open', () => {
    expect(deriveOverall('healthy', 'healthy', 1)).toBe('degraded')
    expect(deriveOverall('healthy', 'unhealthy', 1)).toBe('unhealthy')
  })
})

describe('circuitsAmong', () => {
  const open = [{ origin: 'https://pacs.example.org', retryAfterSeconds: 12 }, { origin: 'https://other-tenant.example.org', retryAfterSeconds: 3 }]

  it("names only the open circuits of this host's own upstreams", () => {
    expect(circuitsAmong(['https://pacs.example.org/dicom-web', 'https://fhir.example.org/fhir'], open))
      .toEqual([{ origin: 'https://pacs.example.org', retryAfterSeconds: 12 }])
    expect(circuitsAmong(['not a url'], open)).toEqual([])
  })
})

describe('keycloakStatusFrom', () => {
  it('blocks sign-in when the Admin API rejects the service account', () => {
    expect(keycloakStatusFrom({ status: 'rejected', reason: 'missing kc-admin-api' }))
      .toEqual({ status: 'unhealthy', reason: 'missing kc-admin-api' })
  })

  it('degrades when the Admin API is unreachable, and is healthy otherwise', () => {
    expect(keycloakStatusFrom({ status: 'unreachable' }).status).toBe('degraded')
    expect(keycloakStatusFrom({ status: 'ok' }).status).toBe('healthy')
    expect(keycloakStatusFrom({ status: 'unknown' }).status).toBe('healthy')
  })
})

describe('adminApiStatus', () => {
  it('reports a recent passive outcome without probing', async () => {
    const health = new AdminApiHealth()
    health.record('rejected', 'admin-api', 401)
    let probes = 0

    const status = await adminApiStatus(health, async () => { probes++ })

    expect(probes).toBe(0)
    expect(status.status).toBe('rejected')
    expect(status.reason).toContain('kc-admin-api')
  })

  it('probes once when no outcome is recent, and reports what the probe recorded', async () => {
    const health = new AdminApiHealth()
    health.record('rejected')
    let probes = 0

    const status = await adminApiStatus(health, async () => { probes++; health.record('ok') }, Date.now() + ADMIN_API_OUTCOME_FRESH_MS + 1)

    expect(probes).toBe(1)
    expect(status).toMatchObject({ status: 'ok', reason: undefined })
  })

  it('is unknown when the probe records nothing, e.g. without admin credentials', async () => {
    const status = await adminApiStatus(new AdminApiHealth(), async () => undefined)
    expect(status).toEqual({ status: 'unknown' })
  })

  it('names refused credentials apart from a rejected token', async () => {
    const health = new AdminApiHealth()
    health.record('rejected', 'token', 401)

    const status = await adminApiStatus(health, async () => undefined)

    expect(status.reason).toContain('credentials')
  })
})
