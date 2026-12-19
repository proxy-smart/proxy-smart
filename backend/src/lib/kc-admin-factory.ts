// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// A TokenProvider instead of admin.auth(): client_credentials issues no refresh token, so the
// library's own refresh path cannot work (test/kc-admin-client-client-credentials.test.ts).

import KcAdminClient from '@keycloak/keycloak-admin-client'
import type { KeycloakAdapterConfig } from '@proxy-smart/auth'
import { config } from '@/config'
import { TokenCache, fetchedTokenFrom, type FetchedToken } from '@/lib/cache/token-cache'
import { type AdminApiHealth, adminApiHealth, adminApiStateOf } from '@/lib/keycloak-admin-health'
import { errorResponseStatus } from '@/lib/type-guards'
import { keycloakFetch } from '@/lib/keycloak-fetch'
import { tracedCall } from '@/lib/tracing/client-spans'

/** The adapter's connection, narrowed to the case where credentials are present. */
export type AdminConnection =
  Required<Pick<KeycloakAdapterConfig, 'baseUrl' | 'realm' | 'adminClientId' | 'adminClientSecret'>>

/** Injectable so tests need no process.env, which cannot differ between concurrent tests. */
export type AdminConnectionSource = () => AdminConnection | null

function connectionFromConfig(): AdminConnection | null {
  if (!config.keycloak.isConfigured) return null

  const { baseUrl, realm, adminClientId, adminClientSecret } = config.keycloak
  if (!baseUrl || !realm || !adminClientId || !adminClientSecret) return null

  return { baseUrl, realm, adminClientId, adminClientSecret }
}

/** Carries the secret: a map key, never a log field. */
const identityOf = (connection: AdminConnection): string =>
  [connection.baseUrl, connection.realm, connection.adminClientId, connection.adminClientSecret].join(' ')

async function requestToken(connection: AdminConnection): Promise<FetchedToken> {
  const tokenUrl = `${connection.baseUrl}/realms/${connection.realm}/protocol/openid-connect/token`
  const res = await keycloakFetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: connection.adminClientId,
      client_secret: connection.adminClientSecret,
    }),
  })

  if (!res.ok) {
    throw new AdminTokenError(res.status)
  }

  return fetchedTokenFrom(await res.json())
}

/** client_credentials refused; `response.status` lets errorResponseStatus read it like an admin client error. */
export class AdminTokenError extends Error {
  readonly response: { status: number }

  constructor(status: number) {
    super(`Keycloak admin token request failed: ${status}`)
    this.name = 'AdminTokenError'
    this.response = { status }
  }
}

/** An Admin API answer the direct-fetch callers read like the admin client's NetworkError. */
export class AdminApiResponseError extends Error {
  constructor(readonly response: Response) {
    super(`Keycloak Admin API answered ${response.status}`)
    this.name = 'AdminApiResponseError'
  }
}

/** Runs every promise-returning resource method through `run`; resource methods need their own `this`. */
function routeResourceCalls(client: KcAdminClient, run: <T>(call: () => Promise<T>) => Promise<T>): KcAdminClient {
  const resources = new WeakMap<object, object>()
  const routed = (resource: object, name: string): object => {
    const existing = resources.get(resource)
    if (existing) return existing
    const proxy = new Proxy(resource, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => tracedCall('keycloak-admin', `${name}.${String(prop)}`, () => {
          const first: unknown = Reflect.apply(value, target, args)
          if (!(first instanceof Promise)) return first
          let attempt = 0
          return run(() => (attempt++ === 0 ? first : Promise.resolve(Reflect.apply(value, target, args))))
        })
      },
    })
    resources.set(resource, proxy)
    return proxy
  }

  return new Proxy(client, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target)
      if (typeof value === 'function') {
        const bound: unknown = value.bind(target)
        return bound
      }
      return value !== null && typeof value === 'object' ? routed(value, String(prop)) : value
    },
  })
}

export function createAdminClientFactory(readConnection: AdminConnectionSource, health: AdminApiHealth = adminApiHealth) {
  const tokens = new TokenCache()
  const tokenFailures = new WeakSet<object>()
  /** By identity (base URL, realm, client, secret), so each tenant keeps its own client. */
  const clients = new Map<string, KcAdminClient>()

  async function tokenFor(connection: AdminConnection): Promise<string> {
    try {
      return await tokens.get(identityOf(connection), () => requestToken(connection))
    } catch (error) {
      const status = errorResponseStatus(error)
      health.record(status === undefined ? 'unreachable' : 'rejected', 'token', status)
      if (error !== null && typeof error === 'object') tokenFailures.add(error)
      throw error
    }
  }

  const fromTokenRequest = (error: unknown): boolean =>
    error !== null && typeof error === 'object' && tokenFailures.has(error)

  function recordFailure(error: unknown): void {
    if (!fromTokenRequest(error)) health.record(adminApiStateOf(error), 'admin-api', errorResponseStatus(error))
  }

  /** A 401 may come from a token issued before the client's scopes changed: drop it and retry once. */
  async function withFreshTokenRetry<T>(identity: string, call: () => Promise<T>): Promise<T> {
    try {
      const result = await call()
      health.record('ok')
      return result
    } catch (error) {
      if (fromTokenRequest(error) || errorResponseStatus(error) !== 401) {
        recordFailure(error)
        throw error
      }
    }
    tokens.delete(identity)
    try {
      const result = await call()
      health.record('ok')
      return result
    } catch (error) {
      recordFailure(error)
      throw error
    }
  }

  return {
    async getClient(): Promise<KcAdminClient | null> {
      const connection = readConnection()
      if (!connection) return null

      const identity = identityOf(connection)
      // Eager, so a refused credential surfaces here rather than mid-request.
      await tokenFor(connection)

      const existing = clients.get(identity)
      if (existing) return existing
      const client = new KcAdminClient({
        baseUrl: connection.baseUrl,
        realmName: connection.realm,
        timeout: config.keycloak.requestTimeoutMs,
      })
      client.registerTokenProvider({ getAccessToken: () => tokenFor(connection) })
      const routedClient = routeResourceCalls(client, (call) => withFreshTokenRetry(identity, call))
      clients.set(identity, routedClient)
      return routedClient
    },

    /** GET/POST/... `/admin/realms/{realm}{path}` as the service account; null when not configured. Throws AdminApiResponseError on a non-2xx. */
    async fetch(path: string, init: RequestInit = {}): Promise<Response | null> {
      const connection = readConnection()
      if (!connection) return null

      const url = `${connection.baseUrl}/admin/realms/${connection.realm}${path}`
      return withFreshTokenRetry(identityOf(connection), async () => {
        const headers = new Headers(init.headers)
        headers.set('Authorization', `Bearer ${await tokenFor(connection)}`)
        const res = await keycloakFetch(url, { ...init, headers })
        if (!res.ok) throw new AdminApiResponseError(res)
        return res
      })
    },

    /** After the service account's own roles change: the cached bearer predates them. */
    invalidateToken(): void {
      const connection = readConnection()
      if (connection) tokens.delete(identityOf(connection))
    },

    reset(): void {
      tokens.clear()
      clients.clear()
    },
  }
}

const defaultFactory = createAdminClientFactory(connectionFromConfig)

/** Create and authenticate a Keycloak admin client, or null if not configured. */
export function getAdminClient(): Promise<KcAdminClient | null> {
  return defaultFactory.getClient()
}

/** An Admin API request as the service account, with the same token and 401 retry as the admin client. */
export function serviceAccountAdminFetch(path: string, init?: RequestInit): Promise<Response | null> {
  return defaultFactory.fetch(path, init)
}

/** After the service account's own roles change: the cached bearer predates them. */
export function invalidateAdminToken(): void {
  defaultFactory.invalidateToken()
}

export function resetAdminClient(): void {
  defaultFactory.reset()
}
