// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { logger } from '@/lib/logger'
import { errorResponseStatus } from '@/lib/type-guards'
import { getAdminClient } from '@/lib/kc-admin-factory'
import { TenantMap } from '@/lib/cache/tenant-map'
import { REDIRECT_URI_ORIGINS, httpOrigin, invalidWebOrigins, redirectUriOrigins } from '@/lib/web-origins'

interface OriginsState {
  /** CORS_ORIGINS merged with the webOrigins of the clients registered in Keycloak. */
  origins: string[]
  nextRefreshAt: number
  reportedInvalid?: string
}

const originsByTenant = new TenantMap<OriginsState>()

function originsState(): OriginsState {
  const existing = originsByTenant.get('cors-origins')
  if (existing) return existing
  const created: OriginsState = { origins: [], nextRefreshAt: 0 }
  originsByTenant.set('cors-origins', created)
  return created
}
const REFRESH_INTERVAL_MS = 5 * 60 * 1000
const RETRY_INTERVAL_MS = 30 * 1000

export function getAllowedOrigins(): string[] {
  return originsState().origins.length > 0 ? originsState().origins : config.cors.origins
}

/** An exact origin match: a look-alike such as `https://allowed.example.evil` must not pass. */
export function isOriginAllowed(origin: string): boolean {
  const candidate = httpOrigin(origin)
  if (!candidate) return false
  return getAllowedOrigins().some(o => httpOrigin(o) === candidate)
}

const PUBLIC_READ_METHODS = new Set(['GET', 'HEAD'])

/** SMART App Launch requires any-origin CORS for discovery, and User-access Brands for the Brand Bundle. */
export function isPublicDiscoveryPath(path: string, method: string): boolean {
  if (!PUBLIC_READ_METHODS.has(method.toUpperCase())) return false
  const fhirBase = `/${config.name}/[^/]+/[^/]+/`
  return [
    new RegExp(`^${fhirBase}(\\.well-known/smart-configuration|metadata)$`),
    /^\/branding\.json$/,
    /^\/(auth\/)?\.well-known\/[^/]+(\/.*)?$/,
    /^\/app-state\/metadata$/,
  ].some((pattern) => pattern.test(path))
}

/** RFC 7591 registration is how a browser origin gets admitted, so it cannot require an admitted one. */
function isOpenRegistrationPath(path: string, method: string): boolean {
  return method.toUpperCase() === 'POST' && path === '/auth/register'
}

/** Paths that answer an unlisted origin, never with credentials; DICOMweb is Bearer-only. */
export function answersAnyOrigin(path: string, method: string, origin: string): boolean {
  if (path.startsWith('/dicomweb') || isPublicDiscoveryPath(path, method)) return true
  return isOpenRegistrationPath(path, method) && httpOrigin(origin) !== null
}

/** Admits a new client's redirect URI origins at once, so its next request need not wait for the refresh. */
export function admitRedirectUriOrigins(redirectUris: readonly string[]): void {
  originsState().origins = [...new Set([...getAllowedOrigins(), ...redirectUriOrigins(redirectUris)])]
  refreshCorsOrigins().catch(() => {})
}

/** Called on startup and after client mutations; failures keep the previous origins. */
export async function refreshCorsOrigins(): Promise<void> {
  try {
    const admin = await getAdminClient()
    if (!admin) {
      originsState().origins = config.cors.origins
      originsState().nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS
      if (process.env.NODE_ENV === 'production') {
        logger.auth.error('No Keycloak admin credentials — SMART app webOrigins cannot be read', {
          adminClientId: config.keycloak.adminClientId ?? '(unset)',
          hasSecret: !!config.keycloak.adminClientSecret,
          consequence: `CORS is limited to CORS_ORIGINS (${originsState().origins.length} origin(s))`,
        })
      }
      return
    }

    const clients = await admin.clients.find()

    const dynamicOrigins = new Set<string>()
    for (const client of clients) {
      for (const origin of client.webOrigins ?? []) {
        if (origin === REDIRECT_URI_ORIGINS) {
          for (const derived of redirectUriOrigins(client.redirectUris ?? [])) dynamicOrigins.add(derived)
        } else if (origin && origin !== '*') {
          dynamicOrigins.add(origin)
        }
      }
    }

    reportInvalidWebOrigins(clients)

    const staticOrigins = config.cors.origins
    originsState().origins = [...new Set([...staticOrigins, ...dynamicOrigins])].filter(Boolean)
    originsState().nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS

    logger.auth.debug('CORS origins refreshed', {
      static: staticOrigins.length,
      dynamic: dynamicOrigins.size,
      total: originsState().origins.length,
    })
  } catch (error) {
    originsState().nextRefreshAt = Date.now() + RETRY_INTERVAL_MS
    // Admin-client errors often say only "Unable to determine error message"; name what was attempted.
    const detail = error instanceof Error ? error.message : String(error)
    const status = errorResponseStatus(error)
    logger.auth.error('Failed to refresh CORS origins from Keycloak — falling back to CORS_ORIGINS', {
      detail,
      ...(status ? { status } : {}),
      keycloakBaseUrl: config.keycloak.baseUrl,
      realm: config.keycloak.realm,
      adminClientId: config.keycloak.adminClientId,
      consequence: 'SMART app webOrigins are NOT in effect',
    })
    if (originsState().origins.length === 0) {
      originsState().origins = config.cors.origins
    }
  }
}

/** Warns once per distinct set, so a stored web origin the admin API would refuse is visible without being changed. */
function reportInvalidWebOrigins(clients: Parameters<typeof invalidWebOrigins>[0]): void {
  const invalid = invalidWebOrigins(clients)
  const key = invalid.map(({ clientId, origin }) => `${clientId} ${origin}`).join('\n')
  if (key === (originsState().reportedInvalid ?? '')) return
  originsState().reportedInvalid = key
  if (invalid.length === 0) return
  logger.admin.warn('Keycloak clients have web origins the admin API refuses; update them to exact origins', {
    clients: invalid.map(({ clientId, origin }) => ({ clientId, origin })),
  })
}

/** Starts at most one background refresh per interval, however many requests arrive. */
export function refreshIfStale(): void {
  if (Date.now() < originsState().nextRefreshAt) return
  originsState().nextRefreshAt = Date.now() + RETRY_INTERVAL_MS
  refreshCorsOrigins().catch(() => {})
}

/** The request's `Origin` when allowed, for `Access-Control-Allow-Origin`; null otherwise. */
export function allowedOrigin(req: Request): string | null {
  const origin = req.headers.get('origin')
  if (!origin) return null
  return isOriginAllowed(origin) ? origin : null
}
