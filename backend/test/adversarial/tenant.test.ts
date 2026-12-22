// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { parseJson } from '@proxy-smart/guards'
import { FHIR_SERVER, PATIENT_A, PATIENT_B, PUBLIC_CLIENT, REALM, TENANT, TENANT_ONLY_USER, onTenant, requireStack, seeded, stackEnv, type Credentials } from './fixtures'
import { fhir, resourcesNaming, tokenRequest, tokensFrom, userToken, type HttpResult } from './client'
import { authorizeOnly } from './browser'

const live = stackEnv()
const A = PATIENT_A.patientId
const ADMIN = { username: 'admin' }
const ADMIN_PATHS = ['/admin/healthcare-users', '/admin/fhir-servers', '/admin/smart-apps']
const OPERATOR_PATHS = ['/admin/keycloak-config', '/admin/restart', '/admin/shutdown', '/platform/tenants']

/** A token straight from one of the realms on the shared Keycloak, through the public test client. */
async function realmToken(keycloakUrl: string, realm: string, user: Credentials, scope: string): Promise<string> {
  const res = await fetch(`${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: PUBLIC_CLIENT, username: user.username, password: user.password, scope }).toString(),
  })
  const text = await res.text()
  return tokensFrom({ status: res.status, body: parseJson(text), text, request: `token from ${realm}` }).accessToken
}

const authenticated = (headers: Record<string, string>, token: string): Record<string, string> => (token ? { ...headers, authorization: `Bearer ${token}` } : headers)

async function get(url: string, token = ''): Promise<HttpResult> {
  const res = await fetch(url, { headers: authenticated({ accept: 'application/json' }, token), redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  const text = await res.text()
  return { status: res.status, body: parseJson(text) ?? text, text, request: `GET ${url}` }
}

describe.skipIf(!live)('a second realm served by the same nodes', () => {
  const env = () => requireStack(live)
  const tenantNodes = () => env().nodes.map(onTenant)
  const tokens = { patient: '', admin: '', tenantPatient: '', tenantAdmin: '' }

  beforeAll(async () => {
    const [n1] = env().nodes
    tokens.patient = (await userToken(env(), n1, seeded(PATIENT_A), 'openid fhirUser patient/*.read')).accessToken
    tokens.admin = (await userToken(env(), n1, seeded(ADMIN), 'openid', `${env().publicUrl}/mcp`)).accessToken
    tokens.tenantPatient = await realmToken(env().keycloakUrl, TENANT.realm, seeded(PATIENT_A), 'openid fhirUser patient/*.read')
    tokens.tenantAdmin = await realmToken(env().keycloakUrl, TENANT.realm, seeded(ADMIN), 'openid')
  })

  it.serial('sends a sign-in on each host to its own realm, whichever host the node answered first', async () => {
    const realmOf = (location: URL) => /\/realms\/([^/]+)\//.exec(location.pathname)?.[1]
    for (const [node, tenantNode] of env().nodes.map((node, i) => [node, tenantNodes()[i]] as const)) {
      expect(realmOf(await authorizeOnly(env(), node, { scope: 'openid', aud: null }))).toBe(REALM)
      expect(realmOf(await authorizeOnly(env(), tenantNode, { scope: 'openid', aud: null }))).toBe(TENANT.realm)
      expect(realmOf(await authorizeOnly(env(), node, { scope: 'openid', aud: null }))).toBe(REALM)
    }
  })

  it.serial('refuses tokens of the tenant realm on the deployment host: FHIR, DICOMweb and the admin API, on every node', async () => {
    for (const node of env().nodes) {
      const read = await fhir(env(), node, tokens.tenantPatient, `Patient/${A}`)
      expect(read.status, `${node}: ${read.text.slice(0, 200)}`).toBe(401)
      expect(resourcesNaming(read.body, A)).toEqual([])
      expect((await get(`${node}/dicomweb/studies`, tokens.tenantPatient)).status).toBe(401)
      for (const path of ADMIN_PATHS) expect((await get(`${node}${path}`, tokens.tenantAdmin)).status, path).toBeOneOf([401, 403])
    }
  })

  it.serial('refuses tokens of the deployment realm on the tenant host, and serves it none of the deployment\'s FHIR servers', async () => {
    for (const tenantNode of tenantNodes()) {
      const read = await fhir(env(), tenantNode, tokens.patient, `Patient/${A}`)
      expect(read.status, `${tenantNode}: ${read.text.slice(0, 200)}`).toBeOneOf([401, 403, 404])
      expect(resourcesNaming(read.body, A)).toEqual([])
      expect((await get(`${tenantNode}/dicomweb/studies`, tokens.patient)).status).toBeOneOf([401, 404, 501])
      for (const path of ADMIN_PATHS) expect((await get(`${tenantNode}${path}`, tokens.admin)).status, path).toBeOneOf([401, 403])
    }
  })

  it.serial('lists the deployment\'s FHIR servers on its own host only, even right after the same node answered it', async () => {
    for (const [node, tenantNode] of env().nodes.map((node, i) => [node, tenantNodes()[i]] as const)) {
      expect((await get(`${node}/fhir-servers`)).text).toContain(FHIR_SERVER)
      const tenantList = await get(`${tenantNode}/fhir-servers`)
      expect(tenantList.text, tenantNode).not.toContain(FHIR_SERVER)
    }
  })

  it.serial('answers 404 on the tenant host for the operator\'s routes, even with the operator\'s token', async () => {
    for (const tenantNode of tenantNodes()) {
      for (const path of OPERATOR_PATHS) {
        for (const token of ['', tokens.admin, tokens.tenantAdmin]) expect((await get(`${tenantNode}${path}`, token)).status, path).toBe(404)
      }
    }
  })

  it.serial('signs no user of one realm in through the other realm\'s host', async () => {
    expect(await realmToken(env().keycloakUrl, TENANT.realm, TENANT_ONLY_USER, 'openid')).not.toBe('')
    for (const [node, tenantNode] of env().nodes.map((node, i) => [node, tenantNodes()[i]] as const)) {
      const intoDeployment = await tokenRequest(node, { grant_type: 'password', client_id: PUBLIC_CLIENT, username: TENANT_ONLY_USER.username, password: TENANT_ONLY_USER.password, scope: 'openid' })
      expect(intoDeployment.status, node).toBeOneOf([400, 401])
      const intoTenant = await tokenRequest(tenantNode, { grant_type: 'password', client_id: PUBLIC_CLIENT, username: PATIENT_B.username, password: PATIENT_B.password, scope: 'openid' })
      expect(intoTenant.status, tenantNode).toBeOneOf([400, 401])
    }
  })
})
