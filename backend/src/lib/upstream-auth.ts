// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { AsyncLocalStorage } from 'node:async_hooks'
import { parseTokenScopes } from '@proxy-smart/auth'
import type { UpstreamAuth, UpstreamCaller } from '@proxy-smart/extension-api'
import { ConfigurationError } from './admin-utils'
import { tokenClientId, type ClaimSet } from './jwt-claims'
import { currentTenant } from './tenant-context'
import { optionalString } from './type-guards'

const registered = new Map<string, UpstreamAuth>()

export function registerUpstreamAuth(auth: UpstreamAuth): void {
  if (!auth.name.trim()) throw new Error('An upstream authentication needs a name')
  if (registered.has(auth.name)) throw new Error(`Upstream authentication ${auth.name} is already registered`)
  registered.set(auth.name, auth)
}

export function unregisterUpstreamAuth(name: string): void {
  registered.delete(name)
}

export function upstreamAuthNames(): string[] {
  return [...registered.keys()]
}

export function requireUpstreamAuth(name: string): UpstreamAuth {
  const auth = registered.get(name)
  if (!auth) throw new ConfigurationError(`Upstream authentication ${name} is not installed; no request is sent to this server`)
  return auth
}

interface CallerScope {
  token: string
  caller: UpstreamCaller
}

const bearerToken = (authorization: string | null): string => (authorization ?? '').replace(/^Bearer\s+/i, '').trim()

const callers = new AsyncLocalStorage<CallerScope>()

export function upstreamCallerOf(tokenPayload: ClaimSet): UpstreamCaller | undefined {
  const subject = optionalString(tokenPayload.sub)
  if (!subject) return undefined
  const clientId = tokenClientId(tokenPayload)
  const tenant = currentTenant()?.realm
  return { subject, ...(clientId ? { clientId } : {}), ...(tenant ? { tenant } : {}), scopes: [...parseTokenScopes(tokenPayload)] }
}

export function runAsUpstreamCaller<T>(caller: { tokenPayload: ClaimSet; authHeader: string }, fn: () => T): T {
  const token = bearerToken(caller.authHeader)
  const identity = token ? upstreamCallerOf(caller.tokenPayload) : undefined
  return identity ? callers.run({ token, caller: identity }, fn) : fn()
}

export function upstreamCallerFor(authorization: string | null): UpstreamCaller | undefined {
  const scope = callers.getStore()
  const token = bearerToken(authorization)
  return scope && token && token === scope.token ? scope.caller : undefined
}

const FHIR_HEADERS: ReadonlySet<string> = new Set([
  'content-type', 'if-match', 'if-none-match', 'if-none-exist', 'if-modified-since', 'prefer', 'cache-control',
  'x-request-id', 'x-correlation-id', 'x-provenance', 'traceparent', 'tracestate', 'user-agent',
])

function fhirHeaders(source: Headers): Headers {
  return new Headers([...source].filter(([name]) => FHIR_HEADERS.has(name) || name.startsWith('accept')))
}

export async function authenticatedInit(auth: UpstreamAuth, url: string, init: RequestInit): Promise<RequestInit> {
  const received = new Headers(init.headers)
  const caller = upstreamCallerFor(received.get('authorization'))
  const headers = fhirHeaders(received)
  const method = (init.method ?? 'GET').toUpperCase()
  let body: Uint8Array<ArrayBuffer> | undefined
  if (init.body !== undefined && init.body !== null) {
    const encoded = new Response(init.body)
    const contentType = encoded.headers.get('content-type')
    if (contentType && !headers.has('content-type')) headers.set('content-type', contentType)
    body = new Uint8Array(await encoded.arrayBuffer())
  }
  const signed = await auth.authenticate({ url, method, headers, ...(body ? { body } : {}), ...(caller ? { caller } : {}) })
  return { ...init, method, headers: signed, body, redirect: 'manual' }
}
