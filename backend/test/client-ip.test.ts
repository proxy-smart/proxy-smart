// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { clientIp, forwardedClientIp } from '../src/lib/client-ip'

const request = (headers: Record<string, string> = {}) => new Request('http://proxy.test/auth/token', { headers })

describe('forwardedClientIp', () => {
  it('uses the socket peer and ignores X-Forwarded-For when no proxy is trusted', () => {
    expect(forwardedClientIp('6.6.6.6, 10.0.0.1', '203.0.113.9', 0)).toBe('203.0.113.9')
  })

  it('takes the rightmost entry behind one trusted proxy, so a client-supplied prefix is ignored', () => {
    expect(forwardedClientIp('6.6.6.6, 198.51.100.7', '10.0.0.1', 1)).toBe('198.51.100.7')
  })

  it('counts trusted hops from the right', () => {
    expect(forwardedClientIp('6.6.6.6, 198.51.100.7, 10.0.0.2', '10.0.0.1', 2)).toBe('198.51.100.7')
  })

  it('falls back to the leftmost entry when the chain is shorter than the trusted hops', () => {
    expect(forwardedClientIp('198.51.100.7', '10.0.0.1', 3)).toBe('198.51.100.7')
  })

  it('falls back to the socket peer when a trusted proxy sent no X-Forwarded-For', () => {
    expect(forwardedClientIp(null, '10.0.0.1', 1)).toBe('10.0.0.1')
  })

  it('skips empty list entries', () => {
    expect(forwardedClientIp('198.51.100.7, , ', '10.0.0.1', 1)).toBe('198.51.100.7')
  })

  it('returns undefined when nothing identifies the client', () => {
    expect(forwardedClientIp(null, undefined, 0)).toBeUndefined()
  })
})

describe('clientIp', () => {
  it('reads X-Forwarded-For from a Request', () => {
    const req = request({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' })
    expect(clientIp(req, { trustedHops: 1 })).toBe('198.51.100.7')
  })

  it('reads X-Forwarded-For from a plain header record', () => {
    expect(clientIp({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }, { trustedHops: 1 })).toBe('198.51.100.7')
  })

  it('does not trust X-Real-IP, which a client can set as easily as anything else', () => {
    expect(clientIp(request({ 'x-real-ip': '6.6.6.6' }), { trustedHops: 0, peer: '203.0.113.9' })).toBe('203.0.113.9')
  })

  it('reads the socket peer from the server that accepted the request', () => {
    const server = { requestIP: () => ({ address: '203.0.113.9' }) }
    expect(clientIp(request(), { trustedHops: 0, server })).toBe('203.0.113.9')
  })

  it('defaults the trusted hops to TRUSTED_PROXY_HOPS', () => {
    const saved = process.env.TRUSTED_PROXY_HOPS
    process.env.TRUSTED_PROXY_HOPS = '1'
    try {
      expect(clientIp(request({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }))).toBe('198.51.100.7')
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS
      else process.env.TRUSTED_PROXY_HOPS = saved
    }
  })

  it('treats an invalid TRUSTED_PROXY_HOPS as no trusted proxy', () => {
    const saved = process.env.TRUSTED_PROXY_HOPS
    process.env.TRUSTED_PROXY_HOPS = 'two'
    try {
      expect(clientIp(request({ 'x-forwarded-for': '6.6.6.6' }), { peer: '203.0.113.9' })).toBe('203.0.113.9')
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS
      else process.env.TRUSTED_PROXY_HOPS = saved
    }
  })
})

describe('clientIp behind CloudFront', () => {
  const secret = 'origin-secret-value'
  const viaEdge = (headers: Record<string, string>) =>
    request({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7, 130.176.0.9', ...headers })

  it('takes the viewer address CloudFront sends when the origin secret matches', () => {
    const req = viaEdge({ 'x-origin-verify': secret, 'cloudfront-viewer-address': '203.0.113.50:46532' })
    expect(clientIp(req, { trustedHops: 1, originSecret: secret })).toBe('203.0.113.50')
  })

  it('reads an IPv6 viewer address with or without brackets', () => {
    for (const address of ['2001:db8::7:443', '[2001:db8::7]:443']) {
      const req = viaEdge({ 'x-origin-verify': secret, 'cloudfront-viewer-address': address })
      expect(clientIp(req, { trustedHops: 1, originSecret: secret })).toBe('2001:db8::7')
    }
  })

  it('ignores a viewer address the client sent itself, without the origin secret', () => {
    const req = viaEdge({ 'cloudfront-viewer-address': '203.0.113.50:46532' })
    expect(clientIp(req, { trustedHops: 1, originSecret: secret })).toBe('130.176.0.9')
  })

  it('ignores a viewer address sent with the wrong origin secret', () => {
    const req = viaEdge({ 'x-origin-verify': 'guess', 'cloudfront-viewer-address': '203.0.113.50:46532' })
    expect(clientIp(req, { trustedHops: 1, originSecret: secret })).toBe('130.176.0.9')
  })

  it('ignores the viewer address when no origin secret is configured', () => {
    const req = viaEdge({ 'x-origin-verify': '', 'cloudfront-viewer-address': '203.0.113.50:46532' })
    expect(clientIp(req, { trustedHops: 1, originSecret: null })).toBe('130.176.0.9')
  })

  it('falls back to the forwarded chain when the viewer address is not an address and port', () => {
    for (const address of ['not-an-ip:80', '203.0.113.50', '']) {
      const req = viaEdge({ 'x-origin-verify': secret, 'cloudfront-viewer-address': address })
      expect(clientIp(req, { trustedHops: 1, originSecret: secret })).toBe('130.176.0.9')
    }
  })

  it('leaves direct traffic without CloudFront headers to the forwarded chain', () => {
    expect(clientIp(request({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }), { trustedHops: 1, originSecret: secret })).toBe('198.51.100.7')
  })

  it('defaults the origin secret to CLOUDFRONT_ORIGIN_SECRET', () => {
    const saved = process.env.CLOUDFRONT_ORIGIN_SECRET
    process.env.CLOUDFRONT_ORIGIN_SECRET = secret
    try {
      const req = viaEdge({ 'x-origin-verify': secret, 'cloudfront-viewer-address': '203.0.113.50:46532' })
      expect(clientIp(req, { trustedHops: 1 })).toBe('203.0.113.50')
    } finally {
      if (saved === undefined) delete process.env.CLOUDFRONT_ORIGIN_SECRET
      else process.env.CLOUDFRONT_ORIGIN_SECRET = saved
    }
  })
})
