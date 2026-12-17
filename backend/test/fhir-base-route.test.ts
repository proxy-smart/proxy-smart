// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { fakeFetch } from './helpers/fake-fetch'
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'
import { mockFhirServerStore } from './helpers/fhir-server-store'
import { z } from 'zod'
import { jsonBody } from './helpers/http'

const UPSTREAM = 'http://upstream.test/fhir'
const upstreamCalls: string[] = []

globalThis.fetch = fakeFetch(async (url: string) => {
    upstreamCalls.push(url)
    if (url.endsWith('/metadata')) {
      return new Response(JSON.stringify({ resourceType: 'CapabilityStatement', implementation: { url: UPSTREAM } }), {
        status: 200, headers: { 'content-type': 'application/fhir+json' },
      })
    }
    const link = [{ relation: 'next', url: `${UPSTREAM}?_getpages=abc&_getpagesoffset=20&_count=20` }]
    return new Response(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', link, entry: [] }), {
      status: 200, headers: { 'content-type': 'application/fhir+json' },
    })
  })

mockFhirServerStore({
  currentFhirServerStore: () => ({ getIsInitialized: () => true }),
  publicServerName: () => 'FHIR Server',
  getServerInfoByName: async (name: string) => (name === 'hapi'
    ? { name: 'hapi', url: UPSTREAM, identifier: 'hapi', lastUpdated: 0, metadata: { fhirVersion: '4.0.1', supported: true } }
    : null),
  fhirResourceUrlFor: (server: { identifier: string; metadata: { fhirVersion: string } }) =>
    `http://localhost/proxy-smart-backend/${server.identifier}/${server.metadata.fhirVersion}`,
})

mock.module('../src/lib/auth', () => ({
  validateAdminToken: async () => { throw new Error('not an admin token') },
  validateToken: async (token: string) => {
    if (token === 'other-server-token') return { sub: 'u1', scope: 'system/*.rs', aud: 'http://localhost/proxy-smart-backend/other/R4' }
    if (token === 'system-read-token') return { sub: 'service', scope: 'system/*.read', aud: `${config.baseUrl}/${config.name}/hapi/R4` }
    if (token !== 'patient-token') throw new AuthenticationError('invalid token')
    return { sub: 'u1', scope: 'openid patient/Observation.rs', patient: 'p1', aud: `${config.baseUrl}/${config.name}/hapi/R4` }
  },
}))

const { config } = await import('../src/config')
const { AuthenticationError } = await import('../src/lib/admin-utils')
const { fhirRoutes } = await import('../src/routes/fhir')
const { pageCursorCache } = await import('../src/lib/cache/page-cursor-cache')

const BASE = `http://localhost/${config.name}/hapi/R4`

function get(query: string, token?: string): Promise<Response> {
  return fhirRoutes.handle(new Request(`${BASE}${query}`, token ? { headers: { authorization: `Bearer ${token}` } } : {}))
}

const BatchResponseBody = z.object({
  type: z.string(),
  entry: z.array(z.object({ response: z.object({ status: z.string() }) })),
})

describe('GET at the FHIR server base', () => {
  beforeEach(() => { upstreamCalls.length = 0 })

  it('does not run a search across all types for an anonymous caller', async () => {
    const res = await get('?_type=Patient')
    expect(res.status).toBe(401)
    expect(upstreamCalls.filter((u) => u.includes('_type'))).toEqual([])
  })

  it('needs an unconstrained wildcard scope for a search across all types', async () => {
    const res = await get('?_type=Patient', 'patient-token')
    expect(res.status).toBe(403)
    expect(upstreamCalls.filter((u) => u.includes('_type'))).toEqual([])
  })

  it.serial('follows a paging link only from a search the caller ran', async () => {
    process.env.CONSENT_ENABLED = 'false'
    pageCursorCache.clear()
    expect((await get('?_getpages=abc&_getpagesoffset=20&_count=20')).status).toBe(401)
    expect((await get('?_getpages=abc&_getpagesoffset=20&_count=20', 'patient-token')).status).toBe(403)
    expect(upstreamCalls).toEqual([])

    expect((await get('/Observation?code=x', 'patient-token')).status).toBe(200)
    upstreamCalls.length = 0
    const res = await get('?_getpages=abc&_getpagesoffset=20&_count=20', 'patient-token')
    expect(res.status).toBe(200)
    expect(upstreamCalls).toEqual([`${UPSTREAM}?_getpages=abc&_getpagesoffset=20&_count=20`])
    delete process.env.CONSENT_ENABLED
  })
})

describe('which server and version a request names', () => {
  const CapabilityBody = z.object({ resourceType: z.literal('CapabilityStatement'), implementation: z.object({ url: z.string() }) })
  const at = (path: string) => fhirRoutes.handle(new Request(`http://localhost/${config.name}/${path}`))

  it('serves the capability statement without a token, under the proxy address', async () => {
    const res = await at('hapi/R4/metadata')
    expect(res.status).toBe(200)
    expect((await jsonBody(res, CapabilityBody)).implementation.url).toBe(`${config.baseUrl}/${config.name}/hapi/R4`)
  })

  it('answers 404 for a server it does not know', async () => {
    expect((await at('unknown/R4/metadata')).status).toBe(404)
  })

  it('answers 400 for a FHIR version it does not support', async () => {
    expect((await at('hapi/R99/metadata')).status).toBe(400)
  })
})

describe('scopes on the way to the FHIR server', () => {
  beforeEach(() => { process.env.CONSENT_ENABLED = 'false' })
  afterEach(() => { delete process.env.CONSENT_ENABLED })

  const send = (method: string, path: string, token: string) => fhirRoutes.handle(new Request(`${BASE}/${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
  }))
  const sentTo = (path: string) => upstreamCalls.filter((url) => url.startsWith(`${UPSTREAM}/${path}`))

  it.serial('answers 401 for a token that does not verify', async () => {
    expect((await send('GET', 'Observation/bad-token', 'forged-token')).status).toBe(401)
    expect(sentTo('Observation/bad-token')).toEqual([])
  })

  it.serial('does not forward a DELETE for a read-only system scope', async () => {
    expect((await send('DELETE', 'Observation/scope-check', 'system-read-token')).status).toBe(403)
    expect(sentTo('Observation/scope-check')).toEqual([])
    expect((await send('GET', 'Observation/scope-check', 'system-read-token')).status).toBe(200)
  })

  it.serial('forwards a POST search only for a resource type in scope', async () => {
    expect((await send('POST', 'Condition/_search', 'patient-token')).status).toBe(403)
    expect(sentTo('Condition/_search')).toEqual([])
    expect((await send('POST', 'Observation/_search', 'patient-token')).status).toBe(200)
    expect(sentTo('Observation/_search')).not.toEqual([])
  })
})

describe('POST at the FHIR server base', () => {
  beforeEach(() => { upstreamCalls.length = 0; process.env.CONSENT_ENABLED = 'false' })
  afterEach(() => { delete process.env.CONSENT_ENABLED })

  it('answers a batch entry by entry instead of refusing or forwarding it whole', async () => {
    const batch = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [{ request: { method: 'GET', url: 'Observation?code=x' } }, { request: { method: 'GET', url: 'Condition' } }],
    }
    const res = await fhirRoutes.handle(new Request(BASE, {
      method: 'POST',
      headers: { authorization: 'Bearer patient-token', 'content-type': 'application/fhir+json' },
      body: JSON.stringify(batch),
    }))
    expect(res.status).toBe(200)
    const body = await jsonBody(res, BatchResponseBody)
    expect(body.type).toBe('batch-response')
    expect(body.entry.map((e) => e.response.status)).toEqual(['200 OK', '403 Forbidden'])
    expect(upstreamCalls.some((u) => u.startsWith(`${UPSTREAM}/Observation?code=x`))).toBe(true)
    expect(upstreamCalls.some((u) => u.includes('/Condition'))).toBe(false)
    expect(upstreamCalls.some((u) => u === UPSTREAM || u === `${UPSTREAM}/`)).toBe(false)
  })
})

describe('a token authorized for another FHIR server', () => {
  beforeEach(() => { upstreamCalls.length = 0 })
  afterEach(() => { delete process.env.FHIR_AUDIENCE_ENFORCEMENT; delete process.env.CONSENT_ENABLED })

  it.serial('is answered with an invalid_token challenge when FHIR_AUDIENCE_ENFORCEMENT=enforce', async () => {
    process.env.FHIR_AUDIENCE_ENFORCEMENT = 'enforce'
    for (const query of ['?_type=Patient', '?_getpages=abc']) {
      const res = await get(query, 'other-server-token')
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
    }
    expect(upstreamCalls).toEqual([])
  })

  it.serial('still reaches the server in audit-only mode', async () => {
    process.env.FHIR_AUDIENCE_ENFORCEMENT = 'audit-only'
    process.env.CONSENT_ENABLED = 'false'
    pageCursorCache.clear()
    expect((await get('/Observation?code=x', 'other-server-token')).status).toBe(200)
    const res = await get('?_getpages=abc&_getpagesoffset=20&_count=20', 'other-server-token')
    expect(res.status).toBe(200)
  })
})
