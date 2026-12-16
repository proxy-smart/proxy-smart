import { describe, it, expect } from 'bun:test'
import { Elysia } from 'elysia'
import { z } from 'zod'
import { statusRoutes } from '../src/routes/status'
import { jsonBody } from './helpers/http'

const HealthBody = z.object({ status: z.string(), uptime: z.number() })

const buildApp = () => new Elysia().use(statusRoutes)

describe('status routes', () => {
  it('public status says whether the deployment is up and which version, and nothing about its upstreams', async () => {
    const res = await buildApp().handle(new Request('http://localhost/status'))
    expect(res.status).toBe(200)

    const data = await jsonBody(res, z.record(z.string(), z.unknown()))
    expect(Object.keys(data).sort()).toEqual(['overall', 'timestamp', 'version'])
  })

  it('health stays a liveness probe and ignores a forced refresh', async () => {
    const res = await buildApp().handle(new Request('http://localhost/health?force=1'))
    expect(res.status).toBe(200)
    const data = await jsonBody(res, HealthBody)
    expect(typeof data.status).toBe('string')
    expect(typeof data.uptime).toBe('number')
  })
})
