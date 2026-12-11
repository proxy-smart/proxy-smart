// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia, t } from 'elysia'
import { config } from '../config'
import { logger } from './logger'
import type { TenantResolver } from '@proxy-smart/extension-api'
import { runInTenant } from './tenant-context'

let resolver: TenantResolver | null = null

/** Operator-only: process control, the Keycloak connection and deployment-wide monitoring, whose journals hold every tenant's events. */
const PLATFORM_ONLY_PATHS: readonly string[] = [
  '/admin/shutdown',
  '/admin/restart',
  '/admin/keycloak-config',
  '/platform',
]

/** Called by the deployment's own reverse proxy over its internal network, so the request's host names no tenant. */
const TLS_ASK_PATH = '/tenancy/tls-ask'

export function isPlatformOnlyPath(pathname: string): boolean {
  return PLATFORM_ONLY_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))
}

const notFound = (message: string) => Response.json({ error: 'not_found', message }, { status: 404 })

/** Registers the resolver before the app is created; returns a function that removes it. */
export function registerTenantResolver(next: TenantResolver): () => void {
  if (resolver) throw new Error('A tenant resolver is already registered')
  resolver = next
  return () => {
    if (resolver === next) resolver = null
  }
}

async function inRequestTenant(request: Request, handle: () => unknown): Promise<unknown> {
  if (!resolver) return handle()
  const { pathname } = new URL(request.url)
  if (pathname === TLS_ASK_PATH) return handle()
  const resolution = await resolver.resolve(request)
  if (resolution === 'default') return handle()
  if (resolution === 'unknown') return notFound('No tenant is served on this host.')
  if (isPlatformOnlyPath(pathname)) return notFound('Not available on a tenant host.')
  return runInTenant(resolution.tenant, handle)
}

/** Runs every request, WebSocket upgrades included, inside the tenant its resolver names. */
export const tenantContextPlugin = new Elysia({ name: 'tenant-context' })
  .wrap((handle, request) => (...args: unknown[]) => inRequestTenant(request, () => handle(...args)))

/** Runs a background job for the deployment's realm, then once inside each tenant; one tenant's failure does not stop the rest. */
export async function forEachTenant(job: () => Promise<void>): Promise<void> {
  await job()
  if (!resolver) return
  for (const tenant of await resolver.list()) {
    try {
      await runInTenant(tenant, job)
    } catch (error) {
      logger.server.error('Background job failed for a tenant', { realm: tenant.realm, error })
    }
  }
}

function normalizedHost(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/\.$/, '')
  if (!host || host.length > 253) return null
  try {
    const url = new URL(`https://${host}`)
    return url.host === host ? host : null
  } catch {
    return null
  }
}

/** True for the deployment's own public host and for a host the registered resolver maps to a tenant. */
export async function servesHost(value: string): Promise<boolean> {
  const host = normalizedHost(value)
  if (!host) return false
  if (host === new URL(config.defaultBaseUrl).hostname) return true
  if (!resolver) return false
  try {
    const resolution = await resolver.resolve(new Request(`https://${host}/`, { headers: { host } }))
    return typeof resolution === 'object'
  } catch (error) {
    logger.server.warn('Tenant resolver failed for a certificate request', { host, error })
    return false
  }
}

/** Lets an on-demand TLS issuer ask whether to obtain a certificate for a host: 200 to issue, 404 to refuse. */
export const tlsAskRoutes = new Elysia({ name: 'tenancy-tls-ask' })
  .get(TLS_ASK_PATH, async ({ query }) => new Response(null, { status: (await servesHost(query.domain ?? '')) ? 200 : 404 }), {
    query: t.Object({ domain: t.Optional(t.String()) }),
    detail: { hide: true },
  })
