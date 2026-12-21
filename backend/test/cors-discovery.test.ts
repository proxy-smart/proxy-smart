// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { createApp } from '../src/app-factory'

const app = createApp()
const UNKNOWN_ORIGIN = 'https://unknown-app.example'
const ALLOWED_ORIGIN = 'http://localhost:5173'

function preflight(path: string, origin: string, method = 'GET', headers = 'Authorization'): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}`, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers },
  }))
}

describe('CORS on the proxy', () => {
  it('lets any origin read the Brand Bundle, sending If-None-Match as the spec advises', async () => {
    const res = await preflight('/branding.json', 'https://unknown-app.example', 'GET', 'If-None-Match')
    expect(res.headers.get('access-control-allow-origin')).toBe('https://unknown-app.example')
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('if-none-match')
  })

  it('lets any origin read SMART discovery', async () => {
    const res = await preflight('/proxy-smart-backend/hapi/R4/.well-known/smart-configuration', 'https://unknown-app.example')
    expect(res.headers.get('access-control-allow-origin')).toBe('https://unknown-app.example')
  })

  it('does not open the token endpoint to an unregistered origin, nor to a look-alike of an allowed one', async () => {
    for (const origin of ['https://unknown-app.example', 'http://localhost:5173.evil.example']) {
      const res = await preflight('/auth/token', origin, 'POST')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('lets a browser client on any origin register dynamically, without credentials', async () => {
    const res = await preflight('/auth/register', UNKNOWN_ORIGIN, 'POST', 'Content-Type')
    expect(res.headers.get('access-control-allow-origin')).toBe(UNKNOWN_ORIGIN)
    expect(res.headers.get('access-control-allow-credentials')).toBeNull()

    const post = await app.handle(new Request('http://localhost/auth/register', {
      method: 'POST',
      headers: { Origin: UNKNOWN_ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    }))
    expect(post.headers.get('access-control-allow-origin')).toBe(UNKNOWN_ORIGIN)
    expect(post.headers.get('access-control-allow-credentials')).toBeNull()
  })

  it('does not reflect an opaque origin at the registration endpoint', async () => {
    const res = await preflight('/auth/register', 'null', 'POST', 'Content-Type')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('keeps credentials for an allowlisted origin, at registration as everywhere else', async () => {
    for (const path of ['/auth/register', '/auth/token']) {
      const res = await preflight(path, ALLOWED_ORIGIN, 'POST', 'Content-Type')
      expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
      expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    }
  })

  it('never pairs a reflected unlisted origin with credentials', async () => {
    for (const path of ['/branding.json', '/dicomweb/studies']) {
      const res = await preflight(path, UNKNOWN_ORIGIN)
      expect(res.headers.get('access-control-allow-origin')).toBe(UNKNOWN_ORIGIN)
      expect(res.headers.get('access-control-allow-credentials')).toBeNull()
    }
  })

  it('opens only the registration itself, not its management, FHIR or admin paths', async () => {
    const refused: [string, string][] = [
      ['/auth/register/smart_app_x', 'GET'],
      ['/auth/register/smart_app_x', 'DELETE'],
      ['/proxy-smart-backend/hapi/R4/Patient', 'GET'],
      ['/admin/smart-apps', 'GET'],
    ]
    for (const [path, method] of refused) {
      const res = await preflight(path, UNKNOWN_ORIGIN, method)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('admits the MCP 2026-07-28 request headers at preflight', async () => {
    const res = await preflight('/branding.json', 'https://unknown-app.example', 'GET', 'MCP-Protocol-Version, Mcp-Method, Mcp-Name')
    const allowed = res.headers.get('access-control-allow-headers')?.toLowerCase() ?? ''
    for (const header of ['mcp-protocol-version', 'mcp-method', 'mcp-name']) expect(allowed).toContain(header)
  })

  it('lets a cross-origin client read a WWW-Authenticate challenge and advertises no MCP response header that is never sent', async () => {
    const res = await app.handle(new Request('http://localhost/branding.json', { headers: { Origin: 'https://unknown-app.example' } }))
    const exposed = res.headers.get('access-control-expose-headers')?.toLowerCase() ?? ''
    expect(exposed).toContain('www-authenticate')
    expect(exposed).not.toContain('mcp-protocol-version')
  })
})
