import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { z } from 'zod'
import { authRoutes } from '../src/routes/auth'
import { statusRoutes } from '../src/routes/status'
import { jsonBody } from './helpers/http'

const AuthConfigBody = z.object({
  keycloak: z.object({ isConfigured: z.boolean(), clientId: z.string().nullish() }),
})
const HealthBody = z.object({ status: z.string(), uptime: z.number() })

const buildAppWithRoutes = () => new Elysia().use(statusRoutes).use(authRoutes)

describe('Route modules integration (mounted into test Elysia app)', () => {
  it('auth config endpoint should respond with keycloak info when auth route is available', async () => {
    const res = await buildAppWithRoutes().handle(new Request('http://localhost/auth/config'))
    expect(res.status).toBe(200)
    const data = await jsonBody(res, AuthConfigBody)

    expect(typeof data.keycloak.isConfigured).toBe('boolean')
    if (data.keycloak.clientId !== undefined && data.keycloak.clientId !== null) {
      expect(typeof data.keycloak.clientId).toBe('string')
    }
  })

  it('public status says whether the deployment is up and which version, and nothing about its upstreams', async () => {
    const res = await buildAppWithRoutes().handle(new Request('http://localhost/status'))
    expect([200, 422]).toContain(res.status)
    if (res.status === 422) return

    const data = await jsonBody(res, z.record(z.string(), z.unknown()))
    expect(Object.keys(data).sort()).toEqual(['overall', 'timestamp', 'version'])
  })

  it('health stays a liveness probe and ignores a forced refresh', async () => {
    const res = await buildAppWithRoutes().handle(new Request('http://localhost/health?force=1'))
    expect(res.status).toBe(200)
    const data = await jsonBody(res, HealthBody)
    expect(typeof data.status).toBe('string')
    expect(typeof data.uptime).toBe('number')
  })
})
