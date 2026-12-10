// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia } from 'elysia'
import { logger } from './logger'
import type { TenantResolver } from '@proxy-smart/extension-api'
import { runInTenant } from './tenant-context'

let resolver: TenantResolver | null = null

/** Operator-only: process control, the Keycloak connection and deployment-wide monitoring, whose journals hold every tenant's events. */
const PLATFORM_ONLY_PATHS: readonly string[] = [
  '/admin/shutdown',
  '/admin/restart',
  '/admin/keycloak-config',
  '/admin/monitoring',
  '/oauth/monitoring',
  '/consent/monitoring',
  '/platform',
]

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
  const resolution = await resolver.resolve(request)
  if (resolution === 'default') return handle()
  if (resolution === 'unknown') return notFound('No tenant is served on this host.')
  if (isPlatformOnlyPath(new URL(request.url).pathname)) return notFound('Not available on a tenant host.')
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
