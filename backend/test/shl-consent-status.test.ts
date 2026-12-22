// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { shareConsentStatus } from '../src/lib/consent/shl-consent'

const SERVER = 'https://fhir.test/fhir'
const OWNER = 'owner-1'
const share = { patientId: OWNER, fhirServerUrl: SERVER, consentMirrored: false }
const mirrored = { ...share, consentMirrored: true }
const originalFetch = global.fetch
const token = async () => 'service-token'
let counter = 0
const nextShl = () => `shl-status-${++counter}`

function respondWith(handler: () => Promise<Response>): ReturnType<typeof mock> {
  const fetchMock = mock(handler)
  global.fetch = Object.assign(fetchMock, { preconnect: originalFetch.preconnect })
  return fetchMock
}

const consentOf = (status: string, patientId = OWNER) => ({ resourceType: 'Consent', id: `c-${patientId}`, status, patient: { reference: `Patient/${patientId}` } })

function bundleOf(...consents: ReturnType<typeof consentOf>[]): Response {
  return new Response(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: consents.map((resource) => ({ resource })) }), {
    status: 200, headers: { 'content-type': 'application/fhir+json' },
  })
}

const consentBundle = (status?: string) => (status ? bundleOf(consentOf(status)) : bundleOf())

describe('shareConsentStatus', () => {
  afterEach(() => {
    global.fetch = originalFetch
  })

  it('reports an active share consent as standing', async () => {
    respondWith(async () => consentBundle('active'))
    expect(await shareConsentStatus(nextShl(), share, token)).toBe('standing')
  })

  it('reports a share whose consent is not mirrored yet as standing', async () => {
    respondWith(async () => consentBundle())
    expect(await shareConsentStatus(nextShl(), share, token)).toBe('standing')
  })

  it('reports an inactive share consent as revoked', async () => {
    respondWith(async () => consentBundle('inactive'))
    expect(await shareConsentStatus(nextShl(), share, token)).toBe('revoked')
  })

  it('reports an upstream error status as unverifiable', async () => {
    respondWith(async () => new Response('down', { status: 503 }))
    expect(await shareConsentStatus(nextShl(), share, token)).toBe('unverifiable')
  })

  it('reports an unreadable answer as unverifiable', async () => {
    respondWith(async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    expect(await shareConsentStatus(nextShl(), share, token)).toBe('unverifiable')
  })

  it('reports an unreachable server as unverifiable', async () => {
    respondWith(async () => { throw new Error('connection refused') })
    expect(await shareConsentStatus(nextShl(), share, token)).toBe('unverifiable')
  })

  it('reports a missing service token as unverifiable', async () => {
    respondWith(async () => consentBundle('active'))
    expect(await shareConsentStatus(nextShl(), share, async () => { throw new Error('no token') })).toBe('unverifiable')
  })

  it('asks again after an unverifiable answer instead of remembering it', async () => {
    const shl = nextShl()
    respondWith(async () => new Response('down', { status: 503 }))
    expect(await shareConsentStatus(shl, share, token)).toBe('unverifiable')
    const fetchMock = respondWith(async () => consentBundle('inactive'))
    expect(await shareConsentStatus(shl, share, token)).toBe('revoked')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('remembers a definite answer for a short while', async () => {
    const shl = nextShl()
    respondWith(async () => consentBundle('active'))
    expect(await shareConsentStatus(shl, share, token)).toBe('standing')
    const fetchMock = respondWith(async () => consentBundle('inactive'))
    expect(await shareConsentStatus(shl, share, token)).toBe('standing')
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })

  it('reports a mirrored share whose consent is gone as revoked', async () => {
    respondWith(async () => consentBundle())
    expect(await shareConsentStatus(nextShl(), mirrored, token)).toBe('revoked')
  })

  it('searches the owner\'s record only', async () => {
    const fetchMock = respondWith(async () => consentBundle('active'))
    const shl = nextShl()
    await shareConsentStatus(shl, share, token)
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(url.searchParams.get('patient')).toBe(`Patient/${OWNER}`)
    expect(url.searchParams.get('identifier')?.endsWith(`|${shl}`)).toBe(true)
  })

  it('lets no consent in another patient\'s record keep a withdrawn share standing', async () => {
    respondWith(async () => bundleOf(consentOf('active', 'someone-else')))
    expect(await shareConsentStatus(nextShl(), mirrored, token)).toBe('revoked')
    respondWith(async () => bundleOf(consentOf('active', 'someone-else'), consentOf('inactive')))
    expect(await shareConsentStatus(nextShl(), mirrored, token)).toBe('revoked')
  })

  it('lets no consent in another patient\'s record revoke a standing share', async () => {
    respondWith(async () => bundleOf(consentOf('inactive', 'someone-else'), consentOf('active')))
    expect(await shareConsentStatus(nextShl(), mirrored, token)).toBe('standing')
  })
})
