// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { randomUUID, type KeyObject } from 'crypto'
import { connect } from 'net'
import { SignJWT, importJWK, type JWTHeaderParameters } from 'jose'
import { isRecord, optionalString, parseJson, stringArray } from '@proxy-smart/guards'
import { bundleResources, nextPageUrl } from '../../src/lib/fhir-bundle'
import { parseCapabilityStatement, type ServerCapabilities } from '../../src/lib/fhir-capabilities'
import { isCapabilityStatement } from '../../src/lib/fhir-capability-statement'
import { BACKEND_CLIENT, FHIR_SERVER, PUBLIC_CLIENT, SECOND_FHIR_SERVER, backendClientKey, seeded, type Credentials, type StackEnv } from './fixtures'

export interface HttpResult {
  status: number
  body: unknown
  text: string
  /** What was sent, minus credentials: a refusal may echo it, which is no leak. */
  request: string
}

export interface Tokens {
  accessToken: string
  refreshToken?: string
  idToken?: string
  patient?: string
}

function result(status: number, text: string, request: string): HttpResult {
  return { status, text, body: text ? (parseJson(text) ?? text) : null, request }
}

export async function send(url: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<HttpResult> {
  const res = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) })
  const sentHeaders = Object.entries(init.headers ?? {}).filter(([name]) => name.toLowerCase() !== 'authorization')
  const sent = init.body instanceof Uint8Array ? `[${init.body.byteLength} bytes]` : String(init.body ?? '')
  return result(res.status, await res.text(), [init.method ?? 'GET', url, JSON.stringify(sentHeaders), sent].join(' '))
}

/** An HTTP/1.1 request written byte for byte, for what fetch would normalise: dot segments, repeated or forged headers. */
export function rawHttp(node: string, method: string, target: string, headers: Array<[string, string]>, body = ''): Promise<HttpResult> {
  const { hostname, port } = new URL(node)
  const lines = [`${method} ${target} HTTP/1.1`, ...headers.map(([name, value]) => `${name}: ${value}`), ...(body ? [`Content-Length: ${Buffer.byteLength(body)}`] : []), 'Connection: close', '', body]
  const request = [method, target, JSON.stringify(headers.filter(([name]) => name.toLowerCase() !== 'authorization')), body].join(' ')
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const socket = connect({ host: hostname, port: Number(port) }, () => socket.write(lines.join('\r\n')))
    socket.setTimeout(30_000, () => socket.destroy(new Error(`${method} ${target} timed out`)))
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('error', reject)
    socket.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const [head = '', ...rest] = raw.split('\r\n\r\n')
      const body = rest.join('\r\n\r\n')
      const chunked = /^transfer-encoding:\s*chunked/im.test(head)
      resolve(result(Number(head.split(' ')[1] ?? 0), chunked ? dechunk(body) : body, request))
    })
  })
}

function dechunk(body: string): string {
  let out = ''
  let rest = body
  for (;;) {
    const lineEnd = rest.indexOf('\r\n')
    const size = Number.parseInt(rest.slice(0, lineEnd), 16)
    if (lineEnd < 0 || !size) return out
    out += rest.slice(lineEnd + 2, lineEnd + 2 + size)
    rest = rest.slice(lineEnd + 4 + size)
  }
}

function form(url: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<HttpResult> {
  return send(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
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

export function secondFhirBase(env: StackEnv): string {
  return publicFhirBase(env).replace(`/${FHIR_SERVER}/`, `/${SECOND_FHIR_SERVER}/`)
}

/** The MCP endpoint, whose audience the administration API also accepts. */
export function mcpResource(env: StackEnv): string {
  return `${env.publicUrl}/mcp`
}

export function tokensFrom(result: HttpResult): Tokens {
  const body = isRecord(result.body) ? result.body : {}
  const accessToken = optionalString(body.access_token)
  if (result.status !== 200 || !accessToken) throw new Error(`token request answered ${result.status}: ${JSON.stringify(result.body)}`)
  return { accessToken, refreshToken: optionalString(body.refresh_token), idToken: optionalString(body.id_token), patient: optionalString(body.patient) }
}

export function tokenRequest(node: string, fields: Record<string, string>): Promise<HttpResult> {
  return form(`${node}/auth/token`, fields)
}

/** A user token from the public test client, bound to the FHIR server unless another resource is named. */
export async function userToken(env: StackEnv, node: string, user: { username: string; password: string }, scope: string, resource = publicFhirBase(env), clientId = PUBLIC_CLIENT): Promise<Tokens> {
  return tokensFrom(await tokenRequest(node, {
    grant_type: 'password', client_id: clientId, username: user.username, password: user.password, scope, resource,
  }))
}

/** The seeded administrator's token for the administration API, from the public client unless another is named. */
export async function adminToken(env: StackEnv, node: string, clientId = PUBLIC_CLIENT): Promise<string> {
  return (await userToken(env, node, seeded({ username: 'admin' }), 'openid', mcpResource(env), clientId)).accessToken
}

/** A token straight from one realm of the shared Keycloak through the public test client, bypassing the proxy. */
export async function realmToken(keycloakUrl: string, realm: string, user: Credentials, scope: string): Promise<string> {
  const res = await fetch(`${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: PUBLIC_CLIENT, username: user.username, password: user.password, scope }).toString(),
  })
  const text = await res.text()
  return tokensFrom(result(res.status, text, `token from ${realm}`)).accessToken
}

export function refresh(node: string, refreshToken: string, fields: Record<string, string> = {}): Promise<HttpResult> {
  return tokenRequest(node, { grant_type: 'refresh_token', client_id: PUBLIC_CLIENT, refresh_token: refreshToken, ...fields })
}

export function revoke(node: string, token: string, clientId = PUBLIC_CLIENT): Promise<HttpResult> {
  return form(`${node}/auth/revoke`, { token, client_id: clientId })
}

export interface IntrospectionCaller {
  client?: { id: string; secret: string }
  bearer?: string
  fields?: Record<string, string>
}

export function introspect(node: string, token: string, { client, bearer, fields }: IntrospectionCaller): Promise<HttpResult> {
  const authorization = client ? `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}` : bearer && `Bearer ${bearer}`
  return form(`${node}/auth/introspect`, { token, ...fields }, authorization ? { authorization } : {})
}

export interface AssertionOverrides {
  claims?: Record<string, unknown>
  header?: Partial<JWTHeaderParameters>
  key?: KeyObject
}

/** A private_key_jwt assertion for the backend-services client, audienced to the proxy's token endpoint. */
export async function clientAssertion(env: StackEnv, { claims, header, key }: AssertionOverrides = {}): Promise<string> {
  const { kid, jwk } = backendClientKey()
  const now = Math.floor(Date.now() / 1000)
  const alg = header?.alg ?? 'RS384'
  return new SignJWT({
    iss: BACKEND_CLIENT, sub: BACKEND_CLIENT, aud: `${env.publicUrl}/auth/token`, jti: randomUUID(), iat: now, exp: now + 240, ...claims,
  })
    .setProtectedHeader({ kid, typ: 'JWT', ...header, alg })
    .sign(key ?? await importJWK(jwk, alg))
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

export interface FhirInit {
  method?: string
  body?: unknown
  /** A body sent as written: JSON that JSON.stringify cannot produce, such as repeated keys, or bytes. */
  raw?: string | Uint8Array<ArrayBuffer>
  form?: Record<string, string>
  headers?: Record<string, string>
}

/** One FHIR interaction against a node, relative to the server base or as an absolute public URL; an empty token sends none. */
export function fhir(env: StackEnv, node: string, token: string, path: string, init: FhirInit = {}): Promise<HttpResult> {
  const url = path.startsWith('http') ? onNode(path, node) : `${onNode(publicFhirBase(env), node)}/${path}`
  const headers: Record<string, string> = { accept: 'application/fhir+json', ...(token && { authorization: `Bearer ${token}` }), ...init.headers }
  let body: string | Uint8Array<ArrayBuffer> | undefined
  if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(init.form).toString()
  } else if (init.body !== undefined || init.raw !== undefined) {
    headers['content-type'] ??= 'application/fhir+json'
    body = init.raw ?? JSON.stringify(init.body)
  }
  return send(url, { method: init.method ?? (body === undefined ? 'GET' : 'POST'), headers, body })
}

/** A search and every page after it, following the proxy's next links on alternating nodes. */
/** What the FHIR server under attack declares, as the proxy reads it: servers differ in the operations they offer. */
export async function serverCapabilities(env: StackEnv): Promise<ServerCapabilities> {
  const metadata = (await fhir(env, env.nodes[0], '', 'metadata')).body
  if (!isCapabilityStatement(metadata)) throw new Error('the proxy serves no CapabilityStatement')
  return parseCapabilityStatement(metadata, publicFhirBase(env), FHIR_SERVER)
}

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

/** What a patient's chart holds, read as that patient, to recognise any part of it in another caller's answer. */
export interface RecordManifest {
  patientId: string
  references: Set<string>
  strings: Set<string>
}

function walk(value: unknown, visit: (node: Record<string, unknown>) => void): void {
  if (Array.isArray(value)) for (const item of value) walk(item, visit)
  else if (isRecord(value)) {
    visit(value)
    for (const child of Object.values(value)) walk(child, visit)
  }
}

function resourceReferences(body: unknown): Set<string> {
  return new Set(resourcesIn(body).map(([reference]) => reference))
}

function resourcesIn(body: unknown): Array<[string, Record<string, unknown>]> {
  const found: Array<[string, Record<string, unknown>]> = []
  walk(body, (node) => {
    if (typeof node.resourceType === 'string' && typeof node.id === 'string' && node.resourceType !== 'Bundle') found.push([`${node.resourceType}/${node.id}`, node])
  })
  return found
}

const MIN_DISTINCTIVE = 6

function distinctiveStrings(resource: Record<string, unknown>): string[] {
  const found: string[] = []
  const keep = (value: unknown) => {
    if (typeof value === 'string' && value.length >= MIN_DISTINCTIVE) found.push(value)
  }
  walk(resource, (node) => {
    if (node.resourceType === 'Patient' && Array.isArray(node.name)) {
      for (const name of node.name) if (isRecord(name)) [name.family, ...(stringArray(name.given) ?? [])].forEach(keep)
    }
    if (Array.isArray(node.identifier)) for (const identifier of node.identifier) if (isRecord(identifier)) keep(identifier.value)
    if (Array.isArray(node.telecom)) for (const telecom of node.telecom) if (isRecord(telecom)) keep(telecom.value)
  })
  return found
}

/** The chart: the Patient, then every resource naming a resource already in it, so Provenance on a record counts but a shared Practitioner does not. */
function chartOf(patientId: string, resources: Array<[string, Record<string, unknown>]>): Map<string, Record<string, unknown>> {
  const chart = new Map(resources.filter(([reference]) => reference === `Patient/${patientId}`))
  for (let grew = true; grew;) {
    grew = false
    for (const [reference, resource] of resources) {
      if (chart.has(reference)) continue
      const text = JSON.stringify(resource)
      if ([...chart.keys()].some((member) => text.includes(`${member}"`) || text.includes(`${member}/`))) {
        chart.set(reference, resource)
        grew = true
      }
    }
  }
  return chart
}

/** Reads the patient's chart with the patient's own token: $everything, and the Provenance, AuditEvent and Consent about it. */
export async function recordManifest(env: StackEnv, token: string, patientId: string): Promise<RecordManifest> {
  const pages = [
    ...(await allPages(env, token, `Patient/${patientId}/$everything?_count=100`, 20)),
    ...(await Promise.all(['Provenance', 'AuditEvent', 'Consent'].map((type) => fhir(env, env.nodes[0], token, `${type}?patient=${patientId}&_count=100`)))),
  ].filter((page) => page.status === 200)
  const chart = chartOf(patientId, pages.flatMap((page) => resourcesIn(page.body)))
  if (!chart.has(`Patient/${patientId}`)) throw new Error(`the manifest of Patient/${patientId} holds no Patient; its own token could not read it`)
  return { patientId, references: new Set(chart.keys()), strings: new Set([...chart.values()].flatMap(distinctiveStrings)) }
}

/** The manifest of a patient user's own chart. */
export async function patientManifest(env: StackEnv, user: Credentials, patientId: string): Promise<RecordManifest> {
  return recordManifest(env, (await userToken(env, env.nodes[0], user, 'openid fhirUser patient/*.read')).accessToken, patientId)
}

/** Every part of the manifest in an answer: a resource of the chart returned, or its reference or identifying text where the request did not carry it. */
export function leaks(manifest: RecordManifest, res: HttpResult): string[] {
  const returned = [...resourceReferences(res.body)].filter((ref) => manifest.references.has(ref))
  const echoed = [...manifest.references, ...manifest.strings].filter((text) => res.text.includes(text) && !res.request.includes(text))
  return [...new Set([...returned, ...echoed])]
}
