// RFC 6749 §3.1.2.3 / §10.6: the proxy rewrites redirect_uri for the IdP, so it must validate it the way Keycloak would.

import { trimTrailingSlashes } from '@proxy-smart/guards'
import type { SmartProxyResult } from './types'

/** An empty list rejects every redirect_uri. */
export type GetRegisteredRedirectUris = (clientId: string) => Promise<string[]>

/** The registered redirect URIs could not be read: an outage on the proxy's side, never the client's fault (RFC 6749 §4.1.2.1). */
export const REDIRECT_URIS_UNAVAILABLE: Extract<SmartProxyResult, { type: 'error' }> = {
  type: 'error',
  status: 503,
  error: 'temporarily_unavailable',
  error_description: "The sign-in service cannot check this app's registered addresses right now. Try again in a moment.",
}

/** The outermost folder above a session's redirect that the client registered: its start page. */
function registeredFolderAbove(redirect: URL, registered: readonly string[]): string | undefined {
  const segments = redirect.pathname.split('/').slice(1, -1)
  return segments
    .reduce<string[]>((folders, segment) => [...folders, `${folders[folders.length - 1]}${segment}/`], [`${redirect.origin}/`])
    .find((folder) => isRedirectUriRegistered(folder, registered))
}

/** Unregistered requested URIs fall back to baseUrl, so /logout is not an open redirect. */
export function resolvePostLogoutUri(opts: {
  baseUrl: string
  sessionRedirectUri?: string
  requested?: string
  registered?: readonly string[]
}): string {
  const fallback = `${trimTrailingSlashes(opts.baseUrl)}/`

  if (opts.sessionRedirectUri) {
    try {
      const redirect = new URL(opts.sessionRedirectUri)
      return registeredFolderAbove(redirect, opts.registered ?? []) ?? redirect.origin
    } catch {
      return fallback
    }
  }

  if (opts.requested && isRedirectUriRegistered(opts.requested, opts.registered ?? [])) {
    return opts.requested
  }

  return fallback
}

/** Exact match (RFC 6749 §3.1.2.3), or a single trailing-`*` Keycloak wildcard. */
export function isRedirectUriRegistered(candidate: string, registered: readonly string[]): boolean {
  return registered.some((pattern) => pattern === candidate || (pattern.endsWith('*') && matchesWildcard(pattern.slice(0, -1), candidate)))
}

/** RFC 8252 §7.3: native apps listen on an ephemeral loopback port, the one case a port wildcard serves. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/** A redirect to a program on the user's own machine, which any local program could be listening for. */
export function isLoopbackUri(uri: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(uri).hostname.toLowerCase())
  } catch {
    return false
  }
}
const PORT_WILDCARD_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/([^/:?#@[\]]+|\[[^\]]+\]):$/i

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/** Keycloak trailing `*`, hardened: same origin after parsing, no userinfo, no dot-segment escape. */
function matchesWildcard(prefix: string, candidate: string): boolean {
  const port = PORT_WILDCARD_PREFIX.exec(prefix)
  if (port) {
    const rest = candidate.slice(prefix.length)
    return LOOPBACK_HOSTS.has(port[1].toLowerCase()) && candidate.startsWith(prefix) && /^\d+(?:[/?#]|$)/.test(rest)
  }

  if (!candidate.startsWith(prefix)) {
    return prefix.endsWith('/') && candidate.split(/[?#]/, 1)[0] === prefix.slice(0, -1)
  }

  const url = parseUrl(candidate)
  if (!url || url.username || url.password) return false
  const anchor = parseUrl(prefix)
  return !anchor || (url.origin === anchor.origin && url.href.startsWith(anchor.href))
}

export const DEFAULT_CALLBACK_PATH = '/auth/smart-callback'

function httpUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

/** A `https://app/*` wildcard has a literal origin and counts; any other `*` does not. */
function redirectOrigin(uri: string): URL | undefined {
  if (!uri.includes('*')) return httpUrl(uri)
  const prefix = uri.slice(0, -1)
  if (!uri.endsWith('/*') || prefix.includes('*')) return undefined
  return httpUrl(prefix)
}

/** Root of a proxy host is never a client's home; an app under a proxy path still can be. */
export function isProxyRoot(url: string | undefined, proxyUrls: readonly (string | undefined)[]): boolean {
  const parsed = httpUrl(url)
  if (!parsed || (parsed.pathname !== '/' && parsed.pathname !== '')) return false
  return proxyUrls.some((proxyUrl) => httpUrl(proxyUrl)?.origin === parsed.origin)
}

/** A loopback URL means nothing to browsers reaching a proxy over the network, e.g. a seeded dev port. */
export function isLoopbackForRemoteProxy(url: string | undefined, proxyUrls: readonly (string | undefined)[]): boolean {
  if (!url || !isLoopbackUri(url)) return false
  const known = proxyUrls.filter((proxyUrl): proxyUrl is string => Boolean(proxyUrl))
  return known.length > 0 && !known.some(isLoopbackUri)
}

/** Keycloak `baseUrl`: client_uri, then launch URL, then first redirect home; a proxy callback on any host is skipped. */
export function resolveClientHomeUrl(opts: {
  clientUri?: string
  launchUrl?: string
  redirectUris?: readonly string[]
  proxyBaseUrl?: string
  proxySiteUrl?: string
}): string | undefined {
  const proxyUrls = [opts.proxyBaseUrl, opts.proxySiteUrl]
  const reachable = (url: URL | undefined): url is URL => Boolean(url) && !isLoopbackForRemoteProxy(url?.href, proxyUrls)

  const declared = [httpUrl(opts.clientUri), httpUrl(opts.launchUrl)].find(reachable)
  if (declared) return declared.toString()

  for (const uri of opts.redirectUris ?? []) {
    const url = redirectOrigin(uri)
    if (!reachable(url) || url.pathname.endsWith(DEFAULT_CALLBACK_PATH)) continue
    if (!isProxyRoot(url.origin, proxyUrls)) return url.origin
    if (url.pathname !== '/' && url.pathname.endsWith('/') && !url.search) return url.href
  }
  return undefined
}
