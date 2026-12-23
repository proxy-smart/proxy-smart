// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** Bumped when the API changes incompatibly; the backend refuses an extension built for another version. */
export const EXTENSION_API_VERSION = 1

/** A tenant is one Keycloak realm served on its own origin; outside any tenant the deployment's own realm and BASE_URL apply. */
export interface Tenant {
  realm: string
  /** Public origin the tenant is reached on, e.g. https://acme.proxy-smart.com */
  origin: string
  /** The realm's own admin service client; without it the backend has no admin access in this tenant. */
  adminClient?: { id: string; secret: string }
}

/** 'default' serves the deployment's own realm; 'unknown' answers 404, so an unregistered host reaches no realm. */
export type TenantResolution = { tenant: Tenant } | 'default' | 'unknown'

/** Maps each request to a tenant; without one, every request uses the deployment's realm. */
export interface TenantResolver {
  resolve(request: Request): TenantResolution | Promise<TenantResolution>
  /** Active tenants, for work that runs outside a request. */
  list(): Promise<Tenant[]>
}

export interface ExtensionLogger {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

/** Who a request to an upstream server is made for; absent for the proxy's own lookups. Never carries the caller's token. */
export interface UpstreamCaller {
  /** The token's `sub`. */
  subject: string
  clientId?: string
  /** The tenant realm, inside a tenant. */
  tenant?: string
  /** The scopes the caller's token was granted. */
  scopes: string[]
}

/** A request the backend is about to send to an upstream server, without the caller's Authorization header. */
export interface UpstreamRequest {
  url: string
  method: string
  headers: Headers
  body?: Uint8Array<ArrayBuffer>
  caller?: UpstreamCaller
}

/** Authenticates the backend's requests to the upstream servers an admin assigned it to (the server's `upstreamAuth` setting). */
export interface UpstreamAuth {
  name: string
  /** The headers to send instead of the request's own; called last, so a signature covers every header and the exact body. */
  authenticate(request: UpstreamRequest): Promise<Headers>
}

/** What the backend hands an extension at startup. */
export interface ProxySmartExtensionApi {
  readonly version: typeof EXTENSION_API_VERSION
  registerTenantResolver(resolver: TenantResolver): void
  /** Serves requests under /platform/ on the deployment's own host; tenant hosts never reach it. */
  servePlatform(handler: (request: Request) => Promise<Response>): void
  runInTenant<T>(tenant: Tenant, fn: () => T): T
  /** Runs a job for the deployment's realm, then once inside each tenant the resolver lists. */
  forEachTenant(job: () => Promise<void>): Promise<void>
  /** Brings the current realm in line (clients, scopes, runtime settings, FHIR servers); inside runInTenant it sets up that tenant. */
  reconcileRealm(): Promise<boolean>
  /** Stops a removed tenant's background work and drops what the backend holds for it in memory. */
  releaseTenant(realm: string): Promise<void>
  /** Resolves when the token is an admin token of the deployment's own realm; rejects otherwise. */
  verifyPlatformAdmin(token: string): Promise<void>
  /** Queries the deployment's database; rejects when it has none. */
  query<Row extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<Row[]>
  readonly logger: ExtensionLogger
  /** Absent on a backend that predates it. */
  registerUpstreamAuth?(auth: UpstreamAuth): void
}

export interface ProxySmartExtension {
  name: string
  apiVersion: number
  register(api: ProxySmartExtensionApi): void | Promise<void>
  /** Runs once the server listens, e.g. to reconcile every tenant. */
  started?(): void | Promise<void>
}

/** The default export of an extension module, checked before the backend trusts it. */
export function isProxySmartExtension(value: unknown): value is ProxySmartExtension {
  if (typeof value !== 'object' || value === null) return false
  const candidate: { name?: unknown; apiVersion?: unknown; register?: unknown; started?: unknown } = value
  return typeof candidate.name === 'string'
    && typeof candidate.apiVersion === 'number'
    && typeof candidate.register === 'function'
    && (candidate.started === undefined || typeof candidate.started === 'function')
}
