// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { adminToken, send } from './client'
import { DICOM_SERVER, FHIR_SERVER, requireStack, stackEnv } from './fixtures'

const live = stackEnv()
const METHODS_READ = 'get'

/** Every published route outside the administration API that answers a plain GET, with path parameters filled with real ids. */
async function publicReads(node: string): Promise<string[]> {
  const spec: unknown = await (await fetch(`${node}/swagger/json`)).json()
  const paths = isRecord(spec) && isRecord(spec.paths) ? spec.paths : {}
  return Object.entries(paths)
    .filter(([path, item]) => !path.startsWith('/admin') && !path.includes('*') && isRecord(item) && METHODS_READ in item)
    .map(([path]) => path
      .replace(/\{(server_id|server_name)\}/g, FHIR_SERVER)
      .replace(/\{serverId\}/g, DICOM_SERVER)
      .replace(/\{fhir_version\}/g, 'R4')
      .replace(/\{[^}]+\}/g, 'adversarial'))
}

/** The upstream addresses only administration may see, as the administrator reads them. */
function upstreamUrls(body: unknown): string[] {
  const servers: unknown[] = isRecord(body) && Array.isArray(body.servers) ? body.servers : []
  return servers.flatMap((server) => {
    const url = isRecord(server) ? optionalString(server.url) ?? optionalString(server.baseUrl) : undefined
    return url ? [new URL(url).host] : []
  })
}

describe.skipIf(!live)('what the proxy tells a caller without a token', () => {
  const env = () => requireStack(live)
  const secrets: string[] = []

  beforeAll(async () => {
    const [n1] = env().nodes
    const admin = await adminToken(env(), n1)
    for (const path of ['/admin/fhir-servers', '/admin/dicom-servers']) {
      const res = await send(`${n1}${path}`, { headers: { authorization: `Bearer ${admin}` } })
      secrets.push(...upstreamUrls(res.body))
    }
  })

  it.serial('reads every upstream FHIR and DICOM address from the administration API (control)', () => {
    expect(secrets.length).toBeGreaterThanOrEqual(3)
    expect(secrets.some((host) => host.includes(new URL(env().publicUrl).host))).toBe(false)
  })

  it.serial('names no upstream address on any published route outside the administration API, on every node', async () => {
    const routes = await publicReads(env().nodes[0])
    expect(routes.length).toBeGreaterThan(40)
    const named: string[] = []
    for (const node of env().nodes) {
      for (const path of routes) {
        const { text } = await send(`${node}${path}`, { redirect: 'manual' })
        for (const host of secrets) if (text.includes(host)) named.push(`${path} on ${node}: ${host}`)
      }
    }
    expect(named).toEqual([])
  })
})
