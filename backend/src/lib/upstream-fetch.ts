// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import type { MtlsConfigResponseType } from '@/schemas'
import { parseCertificate, serverTls } from './mtls'
import { trimTrailingSlashes } from '@proxy-smart/guards'
import { TenantTtlCache } from './cache/tenant-ttl-cache'
import { currentTenant } from './tenant-context'
import { tenantUrlRejection } from './url-validation'
import { CircuitBreaker } from './resilience/circuit-breaker'
import { DependencyUnavailableError, isUnreachable } from './resilience/unavailable'
import { tracedFetch } from './tracing/client-spans'
import { authenticatedInit, requireUpstreamAuth } from './upstream-auth'
import { upstreamBalancer } from './upstream-balancer'

/** How the proxy reaches an upstream server: plain fetch, mTLS, or a stand-in under test. */
export type UpstreamFetch = (url: string, init?: RequestInit) => Promise<Response>

export type UpstreamTls = BunFetchRequestInitTLS

/** The client identity and trust anchor the deployment gives the proxy for its own upstreams. */
function deploymentTls(): UpstreamTls | undefined {
  const { cert, key, ca } = config.upstreamTls
  const tls: UpstreamTls = { ...(cert && key ? { cert, key } : {}), ...(ca ? { ca } : {}) }
  return Object.keys(tls).length > 0 ? tls : undefined
}

function coversHost(hostname: string): boolean {
  return config.upstreamTls.hosts.some((host) => host.startsWith('.') ? hostname.endsWith(host) : hostname === host)
}

function servedFrom(url: string, base: string): boolean {
  const root = trimTrailingSlashes(base)
  return url === root || url.startsWith(`${root}/`) || url.startsWith(`${root}?`)
}

async function registeredServerTls(url: string): Promise<UpstreamTls | undefined> {
  // Imported on use: the server store reaches its upstreams through this module.
  const { currentFhirServerStore } = await import('./fhir-server-store')
  const server = currentFhirServerStore().getAllServers().find((s) => servedFrom(url, s.url))
  return server ? serverTls(server.identifier) : undefined
}

/** The deployment's client certificate when it applies to `url`: an https host it covers, with a key to go with it. */
export function deploymentCertificateFor(url: string): string | undefined {
  if (!url.startsWith('https://') || !coversHost(new URL(url).hostname)) return undefined
  const { cert, key } = config.upstreamTls
  return cert && key ? cert : undefined
}

/** Which client certificate upstreamFetch presents to a registered server, so mTLS the deployment provides is visible to admins. */
export async function presentedIdentity(serverId: string): Promise<Pick<MtlsConfigResponseType, 'effective' | 'deploymentCertificate'>> {
  if (await serverTls(serverId)) return { effective: 'server' }
  const { currentFhirServerStore } = await import('./fhir-server-store')
  const server = currentFhirServerStore().getServerByName(serverId)
  const cert = server ? deploymentCertificateFor(server.url) : undefined
  if (!cert) return { effective: 'none' }
  try {
    return { effective: 'deployment', deploymentCertificate: parseCertificate(cert) }
  } catch {
    return { effective: 'deployment' }
  }
}

/** TLS for an upstream URL: the server's own mTLS settings first, then the deployment's identity for the hosts it covers. */
export async function upstreamTls(url: string): Promise<UpstreamTls | undefined> {
  if (!url.startsWith('https://')) return undefined
  const own = await registeredServerTls(url)
  if (own) return own
  return coversHost(new URL(url).hostname) ? deploymentTls() : undefined
}

const tenantTargetChecks = new TenantTtlCache<string | null>({ ttlMs: 60 * 1000, maxEntries: 1000 })

/** Inside a tenant the target is checked again at call time, so a host that later resolves inward is refused, and redirects are not followed. */
async function tenantGuardedInit(url: string, init: RequestInit | undefined): Promise<RequestInit | undefined> {
  if (!currentTenant()) return init
  const target = new URL(url)
  const rejection = await tenantTargetChecks.getOrLoad(`${target.protocol}//${target.host}`, async () => (await tenantUrlRejection(url)) ?? null)
  if (rejection) throw new Error(`Upstream ${target.host} refused for this tenant: ${rejection}`)
  return { ...init, redirect: init?.redirect ?? 'manual' }
}

/** An upstream origin that failed UPSTREAM_CIRCUIT_FAILURES times in a row is refused without a request until its cooldown ends. */
export class UpstreamUnavailableError extends DependencyUnavailableError {
  constructor(readonly origin: string, retryAfterSeconds: number) {
    super(`The upstream server ${origin} is not answering`, retryAfterSeconds)
    this.name = 'UpstreamUnavailableError'
  }
}

/** Origins with failures since their last answer; an origin that answers is dropped, so this stays small. */
const circuits = new Map<string, CircuitBreaker>()
const MAX_TRACKED_ORIGINS = 1000

function failedAt(origin: string): void {
  let circuit = circuits.get(origin)
  if (!circuit) {
    if (circuits.size >= MAX_TRACKED_ORIGINS) circuits.delete(circuits.keys().next().value ?? '')
    circuit = new CircuitBreaker({
      threshold: config.upstreamCircuit.failureThreshold,
      cooldownMs: () => config.upstreamCircuit.cooldownMs,
    })
    circuits.set(origin, circuit)
  }
  circuit.failed()
}

/** Origins currently refused, for the system status. */
export function openUpstreamCircuits(): Array<{ origin: string; retryAfterSeconds: number }> {
  return [...circuits].filter(([, circuit]) => circuit.isOpen).map(([origin, circuit]) => ({ origin, retryAfterSeconds: circuit.retryAfterSeconds() }))
}

/** Seconds a caller is told to wait after an upstream timed out. */
export function upstreamRetryAfterSeconds(): number {
  return Math.ceil(config.upstreamCircuit.cooldownMs / 1000)
}

async function upstreamAuthFor(url: string) {
  const { upstreamAuthForUrl } = await import('./fhir-server-store')
  const name = upstreamAuthForUrl(url, servedFrom)
  return name ? requireUpstreamAuth(name) : undefined
}

/** Fetch from an upstream FHIR or DICOMweb server, presenting a client certificate where one is configured and authenticating through the server's upstream authentication. */
export const upstreamFetch: UpstreamFetch = async (url, rawInit) => {
  const guarded = await tenantGuardedInit(url, rawInit)
  const init = { ...guarded, signal: guarded?.signal ?? AbortSignal.timeout(config.fhir.upstreamTimeoutMs) }
  const tls = await upstreamTls(url)
  const auth = await upstreamAuthFor(url)
  const { origin } = new URL(url)
  const circuit = circuits.get(origin)
  if (circuit && !circuit.allow()) throw new UpstreamUnavailableError(origin, circuit.retryAfterSeconds())
  try {
    const response = await tracedFetch('upstream', url, init, async (traced) => {
      const sent = auth ? await authenticatedInit(auth, url, traced) : traced
      return upstreamBalancer.fetch(url, tls ? { ...sent, tls } : sent)
    })
    circuits.delete(origin)
    return response
  } catch (error) {
    if (isUnreachable(error)) failedAt(origin)
    else circuits.delete(origin)
    throw error
  }
}
