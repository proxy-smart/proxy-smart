// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { forwardableHeaders } from '../src/lib/fhir-request-pipeline'

describe('headers the FHIR proxy forwards upstream', () => {
  it('keeps what the FHIR request means and drops what belongs to the connection to the proxy', () => {
    const forwarded = forwardableHeaders(new Headers({
      authorization: 'Bearer t',
      'content-type': 'application/fhir+json',
      prefer: 'return=representation',
      'if-match': 'W/"2"',
      cookie: 'KEYCLOAK_SESSION=abc',
      'proxy-authorization': 'Basic cHJveHk=',
      connection: 'keep-alive, x-hop',
      'x-hop': '1',
      'keep-alive': 'timeout=5',
      te: 'trailers',
      upgrade: 'websocket',
      origin: 'https://app.example.org',
      'access-control-request-method': 'POST',
    }))
    expect(Object.fromEntries(forwarded)).toEqual({
      accept: 'application/fhir+json',
      authorization: 'Bearer t',
      'content-type': 'application/fhir+json',
      prefer: 'return=representation',
      'if-match': 'W/"2"',
    })
  })

  it('keeps the CDN origin secret from upstream servers', () => {
    const forwarded = forwardableHeaders(new Headers({ authorization: 'Bearer t', 'x-origin-verify': 'origin-secret-value' }))
    expect(forwarded.has('x-origin-verify')).toBe(false)
  })
})
