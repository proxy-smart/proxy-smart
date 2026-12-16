// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import { z } from 'zod'
import { EXTENSION_API_VERSION, isProxySmartExtension } from '@proxy-smart/extension-api'
import { loadExtensions, platformRoutes, startExtensions } from '../src/lib/extensions'

let dir = ''
const modulePath = (name: string, source: string) => {
  const path = join(dir, `${name}.mjs`)
  writeFileSync(path, source)
  return path
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'extensions-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const app = () => new Elysia().use(platformRoutes)

const StartedExtension = z.object({ state: z.object({ started: z.boolean() }) })

describe('extension loading', () => {
  it('answers 404 on /platform without an extension', async () => {
    expect((await app().handle(new Request('https://api.example.org/platform/tenants'))).status).toBe(404)
  })

  it('refuses a module whose default export is not an extension', async () => {
    const path = modulePath('not-an-extension', 'export default { hello: "world" }')
    await expect(loadExtensions([path])).rejects.toThrow(/does not export a Proxy Smart extension/)
  })

  it('refuses an extension built for another API version', async () => {
    const path = modulePath('old-api', `export default { name: 'old', apiVersion: ${EXTENSION_API_VERSION + 1}, register() {} }`)
    await expect(loadExtensions([path])).rejects.toThrow(/built for extension API/)
  })

  it('registers a valid extension, serves its platform handler and starts it', async () => {
    const path = modulePath('platform', `
      export const state = { started: false }
      export default {
        name: 'platform-test',
        apiVersion: ${EXTENSION_API_VERSION},
        register(api) {
          api.servePlatform(async (request) => Response.json({ path: new URL(request.url).pathname, api: api.version }))
        },
        started() { state.started = true },
      }`)
    await loadExtensions([path])
    await startExtensions()

    const res = await app().handle(new Request('https://api.example.org/platform/tenants'))
    expect(await res.json()).toEqual({ path: '/platform/tenants', api: EXTENSION_API_VERSION })
    const module = StartedExtension.parse(await import(path))
    expect(module.state.started).toBe(true)
  })

  it('recognizes the extension shape', () => {
    expect(isProxySmartExtension({ name: 'x', apiVersion: 1, register: () => {} })).toBe(true)
    expect(isProxySmartExtension({ name: 'x', apiVersion: 1, register: () => {}, started: 'soon' })).toBe(false)
    expect(isProxySmartExtension(null)).toBe(false)
  })
})
