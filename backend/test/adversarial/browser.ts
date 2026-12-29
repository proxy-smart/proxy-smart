// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createHash, randomBytes } from 'crypto'
import { isRecord, optionalString, parseJson } from '@proxy-smart/guards'
import { onNode, publicFhirBase, send, tokenRequest, type HttpResult } from './client'
import { PUBLIC_CLIENT, type Credentials, type StackEnv } from './fixtures'

export const APP_REDIRECT = 'http://localhost:4567/custom/smart_stu2_2/redirect'
export const OTHER_APP_REDIRECT = 'http://localhost:4567/custom/smart_stu2/redirect'
const MAX_HOPS = 12
const CALLBACK_PATH = '/auth/smart-callback'
const PICKER_PATH = '/patient-picker/'

export interface AuthorizeRequest {
  scope: string
  clientId?: string
  redirectUri?: string
  /** The FHIR base by default; null sends none. */
  aud?: string | null
  launch?: string
}

/** Where the browser landed at the app: the code, or the error the proxy or Keycloak sent back. */
export interface AppRedirect {
  clientId: string
  redirectUri: string
  verifier: string
  sentState: string
  code: string | null
  error: string | null
  state: string | null
  iss: string | null
  /** The proxy callback Keycloak sent the browser to, under the public base. */
  callbackUrl: string | null
  /** Where the proxy sent the browser to choose a patient, with the launch session and code it carries. */
  picker?: URL
}

/** One cookie jar for every localhost port, as a browser keeps it. */
class CookieJar {
  private readonly cookies = new Map<string, string>()

  keep(res: Response): void {
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';')
      const at = pair.indexOf('=')
      if (at <= 0) continue
      const name = pair.slice(0, at).trim()
      const value = pair.slice(at + 1).trim()
      if (value === '' || /;\s*max-age=0\b/i.test(cookie)) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  }
}

const unescapeHtml = (text: string): string => text.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'")

/** The target of the first Keycloak form on the page whose action names this step. */
function formAction(html: string, step: string): string | null {
  for (const [, action = ''] of html.matchAll(/<form\b[^>]*\baction="([^"]+)"/g)) {
    const target = unescapeHtml(action)
    if (target.includes(`/login-actions/${step}`)) return target
  }
  return null
}

/** The hidden fields a Keycloak form posts back with its answer. */
function hiddenFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const [input = ''] of html.matchAll(/<input\b[^>]*type="hidden"[^>]*>/g)) {
    const name = /\bname="([^"]+)"/.exec(input)?.[1]
    if (name) fields[name] = unescapeHtml(/\bvalue="([^"]*)"/.exec(input)?.[1] ?? '')
  }
  return fields
}

const pageTitle = (html: string): string => /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? html.slice(0, 200)

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function authorizeUrl(env: StackEnv, node: string, request: AuthorizeRequest, verifier: string, state: string): string {
  return `${node}/auth/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: request.clientId ?? PUBLIC_CLIENT,
    redirect_uri: request.redirectUri ?? APP_REDIRECT,
    scope: request.scope,
    ...(request.aud !== null && { aud: request.aud ?? publicFhirBase(env) }),
    state,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: 'S256',
    ...(request.launch && { launch: request.launch }),
  })}`
}

/** A browser's way through /authorize, the Keycloak sign-in form and the proxy callback, until it reaches the app. */
export async function signIn(env: StackEnv, node: string, user: Credentials, request: AuthorizeRequest): Promise<AppRedirect> {
  const jar = new CookieJar()
  const verifier = randomBytes(32).toString('base64url')
  const sentState = randomBytes(12).toString('base64url')
  const redirectUri = request.redirectUri ?? APP_REDIRECT
  const visit = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const res = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { accept: 'text/html', cookie: jar.header(), ...(init.body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      signal: AbortSignal.timeout(30_000),
    })
    jar.keep(res)
    return res
  }

  let url = authorizeUrl(env, node, request, verifier, sentState)
  let callbackUrl: string | null = null
  let signedInOnce = false
  const landed = { clientId: request.clientId ?? PUBLIC_CLIENT, redirectUri, verifier, sentState }
  let res = await visit(url)
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      const next = new URL(location, url).href
      if (next.startsWith(redirectUri)) {
        const params = new URL(next).searchParams
        return {
          ...landed,
          code: params.get('code'), error: params.get('error'), state: params.get('state'), iss: params.get('iss'), callbackUrl,
        }
      }
      if (new URL(next).pathname === CALLBACK_PATH) callbackUrl = next
      if (new URL(next).pathname === PICKER_PATH) return { ...landed, code: null, error: null, state: null, iss: null, callbackUrl, picker: new URL(next) }
      url = next.startsWith(env.publicUrl) ? onNode(next, node) : next
      res = await visit(url)
      continue
    }
    const html = await res.text()
    if (res.status >= 400 && url.startsWith(node)) {
      return { ...landed, code: null, error: `http_${res.status}`, state: null, iss: null, callbackUrl }
    }
    const grantAction = res.status === 200 ? formAction(html, 'consent') : null
    if (grantAction && signedInOnce) {
      url = new URL(grantAction, url).href
      res = await visit(url, { method: 'POST', body: new URLSearchParams({ ...hiddenFields(html), accept: 'Yes' }).toString() })
      continue
    }
    const action = res.status === 200 ? formAction(html, 'authenticate') : null
    if (!action || signedInOnce) throw new Error(`the sign-in stopped at ${new URL(url).pathname} with HTTP ${res.status}: ${pageTitle(html)}`)
    signedInOnce = true
    url = action
    res = await visit(action, { method: 'POST', body: new URLSearchParams({ username: user.username, password: user.password, credentialId: '' }).toString() })
  }
  throw new Error(`the sign-in took more than ${MAX_HOPS} redirects`)
}

/** The code exchange as the app sends it; an override of null leaves that field out. */
export function exchangeCode(node: string, grant: AppRedirect, overrides: Record<string, string | null> = {}): Promise<HttpResult> {
  const fields: Record<string, string | null> = {
    grant_type: 'authorization_code',
    code: grant.code ?? '',
    redirect_uri: grant.redirectUri,
    client_id: grant.clientId,
    code_verifier: grant.verifier,
    ...overrides,
  }
  return tokenRequest(node, Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== null)))
}

/** A launch code minted at /auth/launch with the caller's token. */
export async function mintLaunch(node: string, token: string, context: Record<string, unknown>): Promise<HttpResult & { launch?: string }> {
  const res = await fetch(`${node}/auth/launch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(context),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  const body: unknown = text ? parseJson(text) ?? text : null
  const launch = isRecord(body) ? optionalString(body.launch) : undefined
  return { status: res.status, body, text, request: `POST ${node}/auth/launch ${JSON.stringify(context)}`, ...(launch && { launch }) }
}

/** A JSON POST, as the picker and launch endpoints take it, with a bearer token when one is given. */
export function postJson(node: string, path: string, body: Record<string, unknown>, token = ''): Promise<HttpResult> {
  return send(`${node}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  })
}

/** Where a picker submission sends the browser next, from its JSON answer. */
export function redirectUrlOf(res: HttpResult): URL | null {
  const url = isRecord(res.body) ? optionalString(res.body.redirect_url) : undefined
  return url ? new URL(url) : null
}

/** The picker's session and code, read from where the proxy sent the browser. */
export function pickerSession(grant: AppRedirect): { session: string; code: string } {
  const session = grant.picker?.searchParams.get('session')
  const code = grant.picker?.searchParams.get('code')
  if (!session || !code) throw new Error(`the sign-in reached no patient picker: ${grant.error ?? grant.code}`)
  return { session, code }
}

/** Chooses a patient in the picker and redeems the code the app is sent for that launch. */
export async function launchInto(node: string, grant: AppRedirect, patient: string): Promise<HttpResult> {
  const { session, code } = pickerSession(grant)
  const chosen = redirectUrlOf(await postJson(node, '/auth/patient-select', { session, code, patient }))
  return exchangeCode(node, { ...grant, code: chosen?.searchParams.get('code') ?? null })
}

/** The authorize request alone, without following it: where the proxy sends the browser first. */
export async function authorizeOnly(env: StackEnv, node: string, request: AuthorizeRequest): Promise<URL> {
  const verifier = randomBytes(32).toString('base64url')
  const res = await fetch(authorizeUrl(env, node, request, verifier, 'adversarial'), { redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  return new URL(res.headers.get('location') ?? `http://refused.invalid/?status=${res.status}`)
}
