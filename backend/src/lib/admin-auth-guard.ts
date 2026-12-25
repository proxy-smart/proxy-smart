// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Baseline admin auth for every admin route; `.guard({ detail: { security } })` is OpenAPI-only and enforces nothing.

import { Elysia, status } from 'elysia'
import { extractBearer } from '@maxhealth.tech/mcp-http/verify'
import { AuthenticationError, AuthorizationError } from './admin-utils'
import { validateToken, validateAdminToken } from './auth'
import { logger } from './logger'
import { DependencyUnavailableError, unavailableResponse, type RetryLaterControl } from './resilience/unavailable'
import { config } from '../config'
import type { AdminAccess } from './admin-roles'

// Empty by design; exact pathname match.
const PUBLIC_ADMIN_PATHS = new Set<string>()

function isPublicAdminPath(pathname: string): boolean {
  return PUBLIC_ADMIN_PATHS.has(pathname)
}

// Add a prefix only once its handlers also request 'read' access.
const AUDITOR_READABLE_PREFIXES: readonly string[] = ['/admin/idps', '/admin/monitoring', '/admin/fhir-servers']
const SAFE_METHODS = new Set(['GET', 'HEAD'])

function requestedAccess(method: string, pathname: string): AdminAccess {
  const readable = AUDITOR_READABLE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  return SAFE_METHODS.has(method) && readable ? 'read' : 'write'
}

function refuse(set: RetryLaterControl, code: 401 | 403, details: string): never {
  set.status = code
  throw status(code, { error: code === 401 ? 'Unauthorized' : 'Forbidden', details })
}

function unavailable(set: RetryLaterControl, error: DependencyUnavailableError): never {
  throw status(503, unavailableResponse(set, error))
}

interface GuardContext {
  request: Request
  headers: Record<string, string | undefined>
  set: RetryLaterControl
}

async function requireAdmin({ request, headers, set }: GuardContext): Promise<void> {
  const pathname = new URL(request.url).pathname
  if (isPublicAdminPath(pathname)) return

  const token = extractBearer(headers.authorization)
  if (!token) return refuse(set, 401, 'Bearer token required')

  try {
    await validateToken(token)
  } catch (error) {
    if (error instanceof DependencyUnavailableError) return unavailable(set, error)
    logger.auth.warn('Admin guard rejected token (invalid)', {
      path: pathname,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return refuse(set, 401, 'Invalid or expired token')
  }

  try {
    await validateAdminToken(token, requestedAccess(request.method, pathname))
  } catch (error) {
    if (error instanceof DependencyUnavailableError) return unavailable(set, error)
    if (error instanceof AuthorizationError) {
      logger.auth.warn('Admin guard rejected token (insufficient roles)', { path: pathname, error: error.message })
      return refuse(set, 403, 'Admin role required for this deployment')
    }
    if (error instanceof AuthenticationError) {
      logger.auth.warn('Admin guard rejected token (not an admin-client token)', { path: pathname, error: error.message })
      return refuse(set, 403, `Token is not for an admin client (expected ${config.keycloak.adminUiClientId} or ${config.keycloak.adminClientId ?? 'the admin service account'})`)
    }
    logger.auth.error('Admin guard encountered unexpected error', {
      path: pathname,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return refuse(set, 401, 'Authentication failed')
  }
}

// Scoped: propagates to the app mounting adminRoutes only; registered after the audit plugin so 401/403s are audited, and before validation.
export const adminAuthGuard = new Elysia({ name: 'admin-auth-guard' }).onTransform({ as: 'scoped' }, requireAdmin)
