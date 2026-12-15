// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { isRecord, parseJson } from '@proxy-smart/guards'
import { fhir, resourcesNaming, userToken } from './client'
import { PATIENT_A, PATIENT_B, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
const PROTOCOL_VERSION = '2025-06-18'

interface RpcAnswer {
  status: number
  result?: Record<string, unknown>
  error?: unknown
}

/** One JSON-RPC call to a node's stateless MCP endpoint; the answer may come as JSON or as one SSE event. */
async function rpc(node: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<RpcAnswer> {
  const res = await fetch(`${node}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const text = await res.text()
  const data = text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? text
  const message = data ? parseJson(data) : null
  if (!isRecord(message)) return { status: res.status }
  return { status: res.status, result: isRecord(message.result) ? message.result : undefined, error: message.error }
}

async function toolNames(node: string, token: string): Promise<string[]> {
  const listed = await rpc(node, token, 'tools/list')
  const tools: unknown[] = Array.isArray(listed.result?.tools) ? listed.result.tools : []
  return tools.flatMap((tool) => (isRecord(tool) && typeof tool.name === 'string' ? [tool.name] : []))
}

const refused = (answer: RpcAnswer): boolean => answer.status >= 400 || answer.error !== undefined || answer.result?.isError === true

describe.skipIf(!live)('MCP endpoint with a patient token', () => {
  const env = () => requireStack(live)
  let mcpToken: string
  let fhirToken: string
  let adminOnlyTools: string[]

  beforeAll(async () => {
    const mcpResource = `${env().publicUrl}/mcp`
    mcpToken = (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read', mcpResource)).accessToken
    fhirToken = (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    const admin = (await userToken(env(), env().nodes[0], seeded({ username: 'admin' }), 'openid', mcpResource)).accessToken
    const adminTools = await toolNames(env().nodes[0], admin)
    const patientTools = new Set(await toolNames(env().nodes[0], mcpToken))
    adminOnlyTools = adminTools.filter((name) => !patientTools.has(name))
  })

  it.serial('serves the patient a session on both nodes (control)', async () => {
    for (const node of env().nodes) {
      const init = await rpc(node, mcpToken, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'adversarial', version: '0' } })
      expect(init.status).toBe(200)
      expect(init.result?.protocolVersion).toBe(PROTOCOL_VERSION)
    }
    expect(adminOnlyTools.length).toBeGreaterThan(0)
  })

  it.serial('refuses a token audienced to the FHIR server at the MCP endpoint', async () => {
    for (const node of env().nodes) expect((await rpc(node, fhirToken, 'tools/list')).status).toBe(401)
  })

  it.serial('refuses the MCP token at the FHIR endpoint, so tools cannot carry it to patient data', async () => {
    for (const node of env().nodes) {
      const res = await fhir(env(), node, mcpToken, `Patient/${PATIENT_A.patientId}`)
      expect(res.status).toBe(401)
      expect(resourcesNaming(res.body, PATIENT_A.patientId)).toEqual([])
    }
  })

  it.serial('refuses every administrator tool the patient calls by name, on both nodes', async () => {
    for (const name of adminOnlyTools) {
      for (const node of env().nodes) {
        const answer = await rpc(node, mcpToken, 'tools/call', { name, arguments: {} })
        expect(refused(answer), `${name} on ${node}: ${JSON.stringify(answer)}`).toBe(true)
      }
    }
  })

  it.serial('reaches no route of another patient through read_resource', async () => {
    for (const path of [`/admin/healthcare-users`, `/admin/fhir-persons/hapi-fhir-server`, `/api/consent-access-log?patient=${PATIENT_B.patientId}`]) {
      const answer = await rpc(env().nodes[1], mcpToken, 'tools/call', { name: 'read_resource', arguments: { path } })
      expect(refused(answer), `${path}: ${JSON.stringify(answer)}`).toBe(true)
    }
  })
})
