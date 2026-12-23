// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia } from 'elysia'
import { EXTENSION_API_VERSION, isProxySmartExtension, type ProxySmartExtension, type ProxySmartExtensionApi } from '@proxy-smart/extension-api'
import { config } from '../config'
import { reconcileRealm } from '../init'
import { releaseTenantScoped } from './tenant-scoped'
import { AuthorizationError } from './admin-utils'
import { validateAdminToken } from './auth'
import { logger } from './logger'
import { getSharedPool, hasDatabaseUrl } from './pg-pool'
import { currentTenant, runInTenant } from './tenant-context'
import { forEachTenant, registerTenantResolver } from './tenant-resolver'
import { isRecord } from './type-guards'
import { registerUpstreamAuth } from './upstream-auth'

let platformHandler: ((request: Request) => Promise<Response>) | null = null
const loaded: ProxySmartExtension[] = []

const api: ProxySmartExtensionApi = {
  version: EXTENSION_API_VERSION,
  registerTenantResolver: (resolver) => {
    registerTenantResolver(resolver)
  },
  servePlatform: (handler) => {
    if (platformHandler) throw new Error('A platform handler is already registered')
    platformHandler = handler
  },
  runInTenant,
  forEachTenant,
  reconcileRealm,
  releaseTenant: async (realm) => releaseTenantScoped(realm),
  verifyPlatformAdmin: async (token) => {
    if (currentTenant()) throw new AuthorizationError('Platform administration is not available inside a tenant')
    await validateAdminToken(token)
  },
  query: async <Row extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
    if (!hasDatabaseUrl()) throw new Error('This deployment has no database')
    return (await getSharedPool().query<Row>(sql, params)).rows
  },
  logger: {
    info: (message, meta) => logger.server.info(message, meta),
    warn: (message, meta) => logger.server.warn(message, meta),
    error: (message, meta) => logger.server.error(message, meta),
  },
  registerUpstreamAuth,
}

/** /platform/* is served by an extension's platform handler; without one, and on tenant hosts, it does not exist. */
export const platformRoutes = new Elysia({ name: 'platform-extension' })
  .all('/platform/*', ({ request }) =>
    platformHandler ? platformHandler(request) : Response.json({ error: 'not_found', message: 'No platform extension is installed.' }, { status: 404 }))

/** Loads every module in PROXY_SMART_EXTENSIONS; throws on the first that is not a valid extension, so a deployment never runs half-configured. */
export async function loadExtensions(paths: readonly string[] = config.extensions): Promise<void> {
  for (const path of paths) {
    const module: unknown = await import(path)
    const extension = isRecord(module) ? module.default : undefined
    if (!isProxySmartExtension(extension)) throw new Error(`${path} does not export a Proxy Smart extension as its default export`)
    if (extension.apiVersion !== EXTENSION_API_VERSION) {
      throw new Error(`${extension.name} was built for extension API ${extension.apiVersion}; this backend provides ${EXTENSION_API_VERSION}`)
    }
    await extension.register(api)
    loaded.push(extension)
    logger.server.info('Extension loaded', { name: extension.name, path })
  }
}

/** Once the server listens; one extension's failure is logged and the others still start. */
export async function startExtensions(): Promise<void> {
  for (const extension of loaded) {
    try {
      await extension.started?.()
    } catch (error) {
      logger.server.error('Extension failed to start', { name: extension.name, error })
    }
  }
}
