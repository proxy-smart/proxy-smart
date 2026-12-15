// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { randomUUID } from 'crypto'
import { SignJWT, importJWK } from 'jose'
import { isRecord, optionalString, parseJson } from '@proxy-smart/guards'
import { bundleResources, nextPageUrl } from '../../src/lib/fhir-bundle'
import { BACKEND_CLIENT, FHIR_SERVER, PUBLIC_CLIENT, backendClientKey, type StackEnv } from './fixtures'

export interface HttpResult {
  status: number
  body: unknown
  headers: Headers
}

export interface Tokens {
  accessToken: string
  refreshToken?: string
  patient?: string
}

async function send(url: string, init: RequestInit = {}): Promise<HttpResult> {
  const res = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) })
  const text = await res.text()
  return { status: res.status, body: text ? (parseJson(text) ?? text) : null, headers: res.headers }
}

function form(url: string, fields: Record<string, string>): Promise<HttpResult> {
  return send(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })
}

/** A URL the proxy published under its public base, sent to one node instead. */
export function onNode(url: string, node: string): string {
  const target = new URL(url)
  const nodeUrl = new URL(node)
  target.protocol = nodeUrl.protocol
  target.host = nodeUrl.host
  return target.href
}

/** The FHIR base the proxy publishes, as the token audience names it. */
export function publicFhirBase(env: StackEnv): string {
  return `${env.publicUrl}/proxy-smart-backend/${FHIR_SERVER}/R4`
}

export function tokensFrom(result: HttpResult): Tokens {
  const body = isRecord(result.body) ? result.body : {}
  const accessToken = optionalString(body.access_token)
  if (result.status !== 200 || !accessToken) throw new Error(`token request answered ${result.status}: ${JSON.stringify(result.body)}`)
  return { accessToken, refreshToken: optionalString(body.refresh_token), patient: optionalString(body.patient) }
}

export function tokenRequest(node: string, fields: Record<string, string>): Promise<HttpResult> {
  return form(`${node}/auth/token`, fields)
}

/** A user token from the public test client, bound to the FHIR server unless another resource is named. */
export async function userToken(env: StackEnv, node: string, user: { username: string; password: string }, scope: string, resource = publicFhirBase(env)): Promise<Tokens> {
  return tokensFrom(await tokenRequest(node, {
    grant_type: 'password', client_id: PUBLIC_CLIENT, username: user.username, password: user.password, scope, resource,
  }))
}

export function refresh(node: string, refreshToken: string): Promise<HttpResult> {
  return tokenRequest(node, { grant_type: 'refresh_token', client_id: PUBLIC_CLIENT, refresh_token: refreshToken })
}

export function revoke(node: string, token: string): Promise<HttpResult> {
  return form(`${node}/auth/revoke`, { token, client_id: PUBLIC_CLIENT })
}

/** A private_key_jwt assertion for the backend-services client, audienced to the proxy's token endpoint. */
export async function clientAssertion(env: StackEnv, jti = randomUUID()): Promise<string> {
  const { kid, jwk } = backendClientKey()
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS384', kid, typ: 'JWT' })
    .setIssuer(BACKEND_CLIENT)
    .setSubject(BACKEND_CLIENT)
    .setAudience(`${env.publicUrl}/auth/token`)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime('4m')
    .sign(await importJWK(jwk, 'RS384'))
}

export function backendToken(env: StackEnv, node: string, assertion: string, scope = 'system/*.read'): Promise<HttpResult> {
  return tokenRequest(node, {
    grant_type: 'client_credentials',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: assertion,
    scope,
    resource: publicFhirBase(env),
  })
}

/** One FHIR interaction against a node, relative to the server base or as an absolute public URL. */
export function fhir(env: StackEnv, node: string, token: string, path: string, init: { method?: string; body?: unknown; form?: Record<string, string> } = {}): Promise<HttpResult> {
  const url = path.startsWith('http') ? onNode(path, node) : `${onNode(publicFhirBase(env), node)}/${path}`
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/fhir+json' }
  let body: string | undefined
  if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(init.form).toString()
  } else if (init.body !== undefined) {
    headers['content-type'] = 'application/fhir+json'
    body = JSON.stringify(init.body)
  }
  return send(url, { method: init.method ?? (body === undefined ? 'GET' : 'POST'), headers, body })
}

/** A search and every page after it, following the proxy's next links on alternating nodes. */
export async function allPages(env: StackEnv, token: string, path: string, maxPages = 12): Promise<HttpResult[]> {
  const pages: HttpResult[] = []
  let url: string | undefined = path
  while (url && pages.length < maxPages) {
    const page = await fhir(env, env.nodes[pages.length % env.nodes.length], token, url)
    pages.push(page)
    url = page.status === 200 ? nextLink(env, page.body) : undefined
  }
  return pages
}

function resourcesOf(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body) || body.resourceType === 'OperationOutcome') return []
  return body.resourceType === 'Bundle' ? bundleResources(body, isRecord).flatMap(resourcesOf) : [body]
}

/** Every returned resource that names the patient, by id or reference; OperationOutcomes are explanations, not data. */
export function resourcesNaming(body: unknown, patientId: string): string[] {
  const reference = new RegExp(`(^|/|")Patient/${patientId}(["/]|$)`)
  return resourcesOf(body)
    .filter((resource) => (resource.resourceType === 'Patient' && resource.id === patientId) || reference.test(JSON.stringify(resource)))
    .map((resource) => `${String(resource.resourceType)}/${String(resource.id)}`)
}

/** The next page the proxy links to, which stays under its public FHIR base. */
export function nextLink(env: StackEnv, body: unknown): string | undefined {
  return nextPageUrl(body, publicFhirBase(env)) ?? undefined
}

export function errorCode(body: unknown): string | undefined {
  return isRecord(body) ? optionalString(body.error) : undefined
}

/** Polls `check` until it holds and returns how long that took; throws once `boundMs` passes without it. */
export async function elapsedUntil(check: () => Promise<boolean>, boundMs: number, pollMs = 250): Promise<number> {
  const started = Date.now()
  for (;;) {
    if (await check()) return Date.now() - started
    if (Date.now() - started > boundMs) throw new Error(`condition did not hold within ${boundMs} ms`)
    await Bun.sleep(pollMs)
  }
}
