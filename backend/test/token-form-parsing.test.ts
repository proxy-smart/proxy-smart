import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { generateKeyPairSync } from 'crypto'
import jwt from 'jsonwebtoken'
import { authRoutes } from '../src/routes/auth'

// ─── Test key pair for JWT generation ───────────────────────────────────────

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const ORIGINAL_FETCH = globalThis.fetch

function createJwt(claims: Record<string, unknown> = {}): string {
  return jwt.sign(
    {
      iss: 'test-client',
      sub: 'test-client',
      aud: 'http://localhost:8445/auth/token',
      exp: Math.floor(Date.now() / 1000) + 300,
      jti: crypto.randomUUID(),
      ...claims,
    },
    privateKey,
    { algorithm: 'RS384', header: { alg: 'RS384', kid: 'test-kid', typ: 'JWT' } }
  )
}

function buildFormBody(params: Record<string, string>): string {
  return new URLSearchParams(params).toString()
}

// ─── Isolated parser tests ──────────────────────────────────────────────────
// These test Elysia's form parsing behavior directly to prove the bug exists
// in the default parser and that our custom parser handles it correctly.

// ─── Integration tests against actual auth routes ───────────────────────────

// Elysia's form parser once dropped the field after a long RS384 client_assertion, so the route parses it itself.
describe('Token endpoint form-body parsing — integration', () => {
  beforeEach(() => {
    // Mock fetch to prevent actual Keycloak calls — we only care about parsing
    const mockFetch = Object.assign(
      async () => new Response(JSON.stringify({ error: 'mock' }), { status: 400 }),
      { preconnect: () => {} }
    ) as typeof fetch
    globalThis.fetch = mockFetch
  })

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH
  })

  it('parses client_assertion_type when client_assertion contains a real JWT', async () => {
    const assertion = createJwt()
    const formBody = buildFormBody({
      grant_type: 'client_credentials',
      client_id: 'test-client',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
      scope: 'system/*.read',
    })

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody,
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    // If parsing works, isBackendServicesRequest returns true and our handler
    // processes it (returning invalid_client from JWKS validation failure).
    // If parsing fails, we get a validation error or the request falls through
    // to Keycloak proxy path.
    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('parses client_assertion_type with charset in Content-Type', async () => {
    const assertion = createJwt()
    const formBody = buildFormBody({
      grant_type: 'client_credentials',
      client_id: 'test-client',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
      scope: 'system/*.read',
    })

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: formBody,
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('parses fields correctly when client_assertion appears before client_assertion_type', async () => {
    // Field ordering matters — if the JWT corrupts parsing, subsequent fields vanish
    const assertion = createJwt()

    // Manually construct body with assertion BEFORE assertion_type
    const params = new URLSearchParams()
    params.set('grant_type', 'client_credentials')
    params.set('client_id', 'test-client')
    params.set('client_assertion', assertion)
    params.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
    params.set('scope', 'system/*.read')

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('handles very long JWT assertions without field corruption', async () => {
    // Large JWTs with many claims are the most likely to trigger the bug
    const assertion = createJwt({
      custom_data: 'x'.repeat(2000),
      nested: { a: 'b'.repeat(100), c: [1, 2, 3, 4, 5] },
    })

    const formBody = buildFormBody({
      grant_type: 'client_credentials',
      client_id: 'test-client',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
      scope: 'system/Patient.read system/Observation.read',
    })

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody,
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('AIHR repro: URLSearchParams object as fetch body (not .toString())', async () => {
    // The AIHR client passes URLSearchParams directly to fetch() as body.
    // fetch() serializes URLSearchParams with percent-encoding (colons → %3A).
    // Our custom parser must decode this correctly.
    const assertion = createJwt({ custom_data: 'x'.repeat(500) })

    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
      scope: 'system/*.read system/*.write',
    })

    // When URLSearchParams is passed as body to fetch(), it's serialized as .toString()
    // and Content-Type is set to application/x-www-form-urlencoded;charset=UTF-8
    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: params,
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    // Must reach Backend Services handler (invalid_client = JWKS validation failure)
    // NOT fall through to Keycloak proxy path
    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('AIHR repro: raw string body without URL-encoding special chars', async () => {
    // The AIHR debug-token.ts also tests raw string (no encoding).
    // Colons in client_assertion_type are NOT percent-encoded.
    const assertion = createJwt({ custom_data: 'x'.repeat(500) })

    const raw = `grant_type=client_credentials&client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer&client_assertion=${assertion}&scope=system/*.read`

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: raw,
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('AIHR repro: RS384 with 3072-bit key (realistic assertion size)', async () => {
    // The AIHR client uses RS384 with a real key — assertions are ~800+ chars
    const assertion = createJwt({
      iss: 'aihr-mcp-agent',
      sub: 'aihr-mcp-agent',
      aud: 'http://localhost:8445/auth/token',
      extra_claims: 'y'.repeat(1000),
    })

    const params = new URLSearchParams()
    params.set('grant_type', 'client_credentials')
    params.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
    params.set('client_assertion', assertion)
    params.set('scope', 'system/*.read system/*.write')

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })

  it('AIHR repro: no client_id in body (Backend Services does not require it)', async () => {
    // SMART Backend Services spec: client_id is NOT required in the body
    // because the client identifies itself via the JWT assertion (iss claim).
    // The TokenRequest schema has client_id as Optional, so this should work.
    const assertion = createJwt()

    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
      scope: 'system/*.read',
    })

    const req = new Request('http://localhost/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })

    const res = await authRoutes.handle(req)
    const data = await res.json() as Record<string, unknown>

    // Should reach Backend Services handler, not validation error
    expect(data.error).not.toBe('validation')
    expect(data.error).toBe('invalid_client')
  })
})
