// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { UpstreamRequest } from '@proxy-smart/extension-api'
import { currentFhirServerStore } from '../src/lib/fhir-server-store'
import { upstreamFetch } from '../src/lib/upstream-fetch'
import { registerUpstreamAuth, runAsUpstreamCaller, unregisterUpstreamAuth } from '../src/lib/upstream-auth'
import { ConfigurationError } from '../src/lib/admin-utils'
import { loadExtensions } from '../src/lib/extensions'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface Received { authorization: string | null; signed: string | null; body: string }

let upstream: ReturnType<typeof Bun.serve>
let base = ''
let other = ''
const received: Received[] = []
const seen: UpstreamRequest[] = []

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      received.push({ authorization: request.headers.get('authorization'), signed: request.headers.get('x-signed'), body: await request.text() })
      return Response.json({ resourceType: 'Bundle' })
    },
  })
  base = `http://127.0.0.1:${upstream.port}/signed/R4`
  other = `http://127.0.0.1:${upstream.port}/plain/R4`
})

afterAll(async () => {
  await upstream.stop(true)
})

afterEach(() => {
  received.length = 0
  seen.length = 0
  unregisterUpstreamAuth('test-signer')
})

function serve(servers: Array<{ url: string; upstreamAuth?: string }>) {
  return spyOn(currentFhirServerStore(), 'getAllServers').mockReturnValue(servers.map((server, index) => ({
    name: `s${index}`, identifier: `s${index}`, metadata: { fhirVersion: 'R4', serverName: 'HAPI', supported: true }, lastUpdated: 0, ...server,
  })))
}

function registerSigner() {
  registerUpstreamAuth({
    name: 'test-signer',
    authenticate: async (request) => {
      seen.push(request)
      const headers = new Headers(request.headers)
      headers.set('x-signed', `${request.method} ${request.body?.byteLength ?? 0} ${request.caller?.subject ?? 'service'}`)
      return headers
    },
  })
}

const USER = { tokenPayload: { sub: 'user-1', azp: 'app-1', scope: 'openid patient/Observation.rs patient/Patient.cruds' }, authHeader: 'Bearer user-token' }

describe('upstream authentication', () => {
  it.serial("replaces the caller's token on a server assigned to it, with the exact body and the caller named", async () => {
    const servers = serve([{ url: base, upstreamAuth: 'test-signer' }])
    registerSigner()
    const body = JSON.stringify({ resourceType: 'Patient', name: [{ family: 'Müller' }] })
    const response = await runAsUpstreamCaller(USER, () => upstreamFetch(`${base}/Patient`, {
      method: 'post', headers: { authorization: 'Bearer user-token', 'content-type': 'application/fhir+json' }, body,
    }))
    expect(response.status).toBe(200)
    const bytes = new TextEncoder().encode(body).byteLength
    expect(received).toEqual([{ authorization: null, signed: `POST ${bytes} user-1`, body }])
    expect(seen[0]?.caller).toEqual({ subject: 'user-1', clientId: 'app-1', scopes: ['openid', 'patient/Observation.rs', 'patient/Patient.cruds'] })
    expect(seen[0]?.headers.get('authorization')).toBeNull()
    servers.mockRestore()
  })

  it.serial("treats a lookup with the proxy's own token as a request without a user", async () => {
    const servers = serve([{ url: base, upstreamAuth: 'test-signer' }])
    registerSigner()
    await runAsUpstreamCaller(USER, () => upstreamFetch(`${base}/Consent?patient=1`, { headers: { authorization: 'Bearer service-token' } }))
    await upstreamFetch(`${base}/metadata`)
    expect(received.map((r) => [r.authorization, r.signed])).toEqual([[null, 'GET 0 service'], [null, 'GET 0 service']])
    expect(seen.map((r) => r.caller)).toEqual([undefined, undefined])
    servers.mockRestore()
  })

  it.serial('leaves other servers alone: their requests carry the caller token and are not signed', async () => {
    const servers = serve([{ url: base, upstreamAuth: 'test-signer' }, { url: other }])
    registerSigner()
    await runAsUpstreamCaller(USER, () => upstreamFetch(`${other}/Patient`, { headers: { authorization: 'Bearer user-token' } }))
    expect(received).toEqual([{ authorization: 'Bearer user-token', signed: null, body: '' }])
    expect(seen).toHaveLength(0)
    servers.mockRestore()
  })

  it.serial('sends nothing to a server whose upstream authentication no extension registered', async () => {
    const servers = serve([{ url: base, upstreamAuth: 'test-signer' }])
    await expect(upstreamFetch(`${base}/Patient`, { headers: { authorization: 'Bearer user-token' } })).rejects.toBeInstanceOf(ConfigurationError)
    expect(received).toHaveLength(0)
    servers.mockRestore()
  })

  it.serial('refuses a second upstream authentication under a taken name', () => {
    registerSigner()
    expect(registerSigner).toThrow(/already registered/)
  })

  it.serial('is offered to extensions as registerUpstreamAuth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-'))
    try {
      const path = join(dir, 'signer.mjs')
      writeFileSync(path, `export default { name: 'signer', apiVersion: 1, register(api) {
        api.registerUpstreamAuth({ name: 'test-signer', authenticate: async ({ headers }) => { headers.set('x-signed', 'extension'); return headers } })
      } }`)
      await loadExtensions([path])
      const servers = serve([{ url: base, upstreamAuth: 'test-signer' }])
      await upstreamFetch(`${base}/metadata`)
      expect(received[0]?.signed).toBe('extension')
      servers.mockRestore()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
