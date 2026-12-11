// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { expect, test } from 'bun:test'
import { fetchSmartConfiguration, parseSmartConfiguration, type SmartConfigurationFetch } from './smart-configuration'

const BASE = 'https://fhir.example.org/r4'
const WELL_KNOWN = `${BASE}/.well-known/smart-configuration`

async function rejection(pending: Promise<unknown>): Promise<string> {
  return pending.then(() => 'resolved', (error: unknown) => (error instanceof Error ? error.message : String(error)))
}

function serving(response: () => Response, seen: string[] = []): SmartConfigurationFetch {
  return async (url) => {
    seen.push(url)
    return response()
  }
}

test('parseSmartConfiguration types the fields readers use and keeps the rest as published', () => {
  const parsed = parseSmartConfiguration({ issuer: 'https://idp', jwks_uri: 7, capabilities: ['launch-ehr', 3], associated_endpoints: [] })
  expect(parsed).toMatchObject({ issuer: 'https://idp', capabilities: ['launch-ehr'], associated_endpoints: [] })
  expect(parsed?.jwks_uri).toBeUndefined()
  expect(parseSmartConfiguration([])).toBeUndefined()
  expect(parseSmartConfiguration('{}')).toBeUndefined()
})

test('fetchSmartConfiguration reads the well-known document under the base, trailing slashes ignored', async () => {
  const seen: string[] = []
  const config = await fetchSmartConfiguration(`${BASE}//`, { fetchFn: serving(() => Response.json({ issuer: 'https://idp', capabilities: ['sso-openid-connect'] }), seen) })
  expect(seen).toEqual([WELL_KNOWN])
  expect(config?.capabilities).toEqual(['sso-openid-connect'])
})

test('a server that serves no SMART configuration answers undefined', async () => {
  expect(await fetchSmartConfiguration(BASE, { fetchFn: serving(() => new Response('nope', { status: 404 })) })).toBeUndefined()
  expect(await fetchSmartConfiguration(BASE, { fetchFn: serving(() => new Response('<html>', { status: 200 })) })).toBeUndefined()
  expect(await fetchSmartConfiguration(BASE, { fetchFn: serving(() => Response.json(['x'])) })).toBeUndefined()
})

test('an outage throws rather than reading as an absent document', async () => {
  expect(await rejection(fetchSmartConfiguration(BASE, { fetchFn: serving(() => new Response('down', { status: 503 })) }))).toBe(`${WELL_KNOWN} returned HTTP 503`)
  const unreachable: SmartConfigurationFetch = async () => { throw new TypeError('fetch failed') }
  expect(await rejection(fetchSmartConfiguration(BASE, { fetchFn: unreachable }))).toBe('fetch failed')
})

test('the request asks for JSON and is bounded by the timeout', async () => {
  let init: RequestInit | undefined
  const hanging: SmartConfigurationFetch = (_url, requestInit) => {
    init = requestInit
    return new Promise((_resolve, reject) => requestInit.signal?.addEventListener('abort', () => reject(requestInit.signal?.reason)))
  }
  expect(await rejection(fetchSmartConfiguration(BASE, { fetchFn: hanging, timeoutMs: 10 }))).not.toBe('resolved')
  expect(new Headers(init?.headers).get('accept')).toBe('application/json')
})
