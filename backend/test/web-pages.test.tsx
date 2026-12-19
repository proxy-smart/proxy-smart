// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { renderToString } from '@proxy-smart/site-kit'
import { authErrorPage, kcUnavailablePage } from '../src/web/status-pages'
import { contentSecurityPolicy, htmlResponse } from '../src/web/render'
import { InstancePage, instanceView, type InstanceView } from '../src/web/instance-page'
import { discoveredApp as app } from './helpers/discovered-app'

function instance(overrides: Partial<InstanceView> = {}): string {
  return renderToString(<InstancePage view={{ ...instanceView([app()]), ...overrides }} />)
}

describe('instance page', () => {
  it('escapes the brand and server names it renders', () => {
    const html = instance({
      brand: { name: '<script>alert(1)</script>', logoUrl: null },
      servers: [{ name: '<img src=x onerror=alert(1)>', fhirVersion: 'R4', baseUrl: 'https://api.example/proxy/hapi/R4' }],
    })
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('https://api.example/proxy/hapi/R4/.well-known/smart-configuration')
  })

  it('links the admin console only when the deployment opts in', () => {
    expect(instance({ showAdmin: false })).not.toContain('href="/webapp/"')
    expect(instance({ showAdmin: true })).toContain('href="/webapp/"')
  })

  it('names the product once when the deployment runs under the product brand', () => {
    expect(instance({ brand: { name: 'Proxy Smart', logoUrl: null } })).toContain('<title>Proxy Smart</title>')
    expect(instance({ brand: { name: 'Acme Health', logoUrl: null } })).toContain('<title>Acme Health · Proxy Smart</title>')
  })

  it('says so when no FHIR server is registered', () => {
    expect(instance({ servers: [] })).toContain('instance-empty')
  })

  it('shows the test banner only when the deployment stage is beta', () => {
    const previous = process.env.DEPLOYMENT_STAGE
    try {
      process.env.DEPLOYMENT_STAGE = 'beta'
      expect(instance()).toContain('class="stage-banner"')
      process.env.DEPLOYMENT_STAGE = 'production'
      expect(instance()).not.toContain('stage-banner')
      delete process.env.DEPLOYMENT_STAGE
      expect(instance()).not.toContain('stage-banner')
    } finally {
      if (previous === undefined) delete process.env.DEPLOYMENT_STAGE
      else process.env.DEPLOYMENT_STAGE = previous
    }
  })
})

describe('status pages', () => {
  it('keeps the status code and escapes the error text', async () => {
    const res = authErrorPage({ status: 400, error: 'invalid_request', errorDescription: '<img src=x onerror=alert(1)>' })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(body).not.toContain('<img src=x')
  })

  it('leads back to the application first when the page knows the way', async () => {
    const res = authErrorPage({ status: 400, error: 'invalid_request', errorDescription: 'expired', returnUrl: 'https://proxy.example.com/auth/return?client_id=app', logoutUrl: '/auth/logout' })
    const body = await res.text()
    expect(body.indexOf('/auth/return?client_id=app')).toBeGreaterThan(-1)
    expect(body.indexOf('/auth/return?client_id=app')).toBeLessThan(body.indexOf('/auth/logout'))
  })

  it('tells clients when to retry while Keycloak is down', () => {
    const res = kcUnavailablePage()
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('30')
  })
})

describe('page security headers', () => {
  it('sends them with every server-rendered page, whatever proxy sits in front', () => {
    for (const res of [kcUnavailablePage(), authErrorPage({ status: 400, error: 'invalid_request', errorDescription: 'expired' })]) {
      const csp = res.headers.get('Content-Security-Policy') ?? ''
      expect(csp).toContain("frame-ancestors 'self'")
      expect(csp).toContain("object-src 'none'")
      expect(csp).toContain("base-uri 'self'")
      expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
      expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin')
      expect(res.headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()')
    }
  })

  it('lets a page tighten them', () => {
    const res = htmlResponse(<p />, { headers: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': contentSecurityPolicy("'none'") } })
    expect(res.headers.get('X-Frame-Options')).toBe('DENY')
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")
    expect(res.headers.get('Content-Security-Policy')).toContain("object-src 'none'")
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
  })
})
