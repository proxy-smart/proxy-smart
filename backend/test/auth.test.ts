import { describe, it, expect } from 'bun:test'
import { authRoutes } from '../src/routes/auth'

describe('Auth Routes', () => {
  it('should return 404 for unknown auth routes', async () => {
    const res = await authRoutes.handle(new Request('http://localhost/auth/does-not-exist'))
    expect(res.status).toBe(404)
  })
})
