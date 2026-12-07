// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { discoverEndpoints } from '@babelfhir-ts/smart-auth'
import { trimTrailingSlashes } from '@proxy-smart/guards'

/** What HealthLake sends the token-validation function of a SMART-enabled data store. */
export interface HealthLakeEvent {
  datastoreEndpoint?: string
  operationName?: string
  bearerToken?: string
}

export interface HealthLakeAuthPayload {
  iss: string
  aud: string
  iat?: number
  nbf: number
  exp: number
  isAuthorized: boolean
  uid?: string
  scope: string
}

/** The answer HealthLake expects; an empty object refuses a malformed event. */
export type HealthLakeResponse = { authPayload: HealthLakeAuthPayload; iamRoleARN: string } | Record<string, never>

export interface HealthLakeAuthorizerConfig {
  /** The Proxy Smart FHIR base the tokens are issued for; its SMART configuration names the issuer and keys. */
  fhirBaseUrl: string
  /** The role HealthLake assumes to serve an authorized request. */
  roleArn: string
  /** Data store endpoints this function answers for; a request for any other is refused. Empty allows all. */
  datastoreEndpoints?: readonly string[]
  /** `aud` a token must carry. Recommended: the Proxy Smart URL of this server, so tokens for other resources do not pass. */
  audience?: string | readonly string[]
  fetchFn?: typeof fetch
  now?: () => number
}

/** How long the issuer and key set location are reused before Proxy Smart is asked again. */
const DISCOVERY_TTL_MS = 10 * 60_000
/** HealthLake allows the whole answer under a second, so a key fetch may not take most of it. */
const JWKS_TIMEOUT_MS = 700
const CLOCK_TOLERANCE_SECONDS = 30
const RESOURCE_SCOPE = /^(patient|user|system)\/(\*|[A-Z][A-Za-z]+)\.(read|write|\*|[cruds]+)(\?\S*)?$/


/** The SMART resource scopes of a token, the only kind HealthLake acts on. */
export function resourceScopes(scope: unknown): string[] {
  return typeof scope === 'string' ? scope.split(/\s+/).filter((s) => RESOURCE_SCOPE.test(s)) : []
}

interface Verifier {
  issuer: string
  keys: ReturnType<typeof createRemoteJWKSet>
  expires: number
}

/** Validates one HealthLake request; `prime` discovers the issuer and fetches the keys ahead of the first one. */
export interface HealthLakeAuthorizer {
  (event: HealthLakeEvent): Promise<HealthLakeResponse>
  prime(): Promise<void>
}

function denied(datastoreEndpoint: string, roleArn: string): HealthLakeResponse {
  return { authPayload: { iss: '', aud: datastoreEndpoint, nbf: 0, exp: 0, isAuthorized: false, scope: '' }, iamRoleARN: roleArn }
}

/**
 * HealthLake's token-validation function for a data store behind Proxy Smart. It accepts an access
 * token Proxy Smart issued, verified against the keys Proxy Smart publishes, and hands HealthLake
 * the token's resource scopes; HealthLake then enforces them itself.
 */
export function createHealthLakeAuthorizer(config: HealthLakeAuthorizerConfig): HealthLakeAuthorizer {
  const base = trimTrailingSlashes(config.fhirBaseUrl)
  const fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis)
  const now = config.now ?? Date.now
  const allowed = new Set((config.datastoreEndpoints ?? []).map(trimTrailingSlashes))
  let verifier: Promise<Verifier> | undefined

  const currentVerifier = (): Promise<Verifier> => {
    const pending = verifier
    if (pending) return pending
    const next = discoverEndpoints(base, fetchFn).then((smart): Verifier => {
      if (!smart.issuer || !smart.jwks_uri) throw new Error(`${base} publishes no issuer or jwks_uri in its SMART configuration`)
      const keys = createRemoteJWKSet(new URL(smart.jwks_uri), { timeoutDuration: JWKS_TIMEOUT_MS, [customFetch]: fetchFn })
      return { issuer: smart.issuer, keys, expires: now() + DISCOVERY_TTL_MS }
    })
    verifier = next
    next.catch(() => { if (verifier === next) verifier = undefined })
    return next
  }

  const authorize = async (event: HealthLakeEvent): Promise<HealthLakeResponse> => {
    const { datastoreEndpoint, bearerToken } = event
    if (!datastoreEndpoint || !bearerToken) return {}
    if (allowed.size > 0 && !allowed.has(trimTrailingSlashes(datastoreEndpoint))) return denied(datastoreEndpoint, config.roleArn)

    try {
      let current = await currentVerifier()
      if (current.expires <= now()) {
        verifier = undefined
        current = await currentVerifier()
      }
      const token = bearerToken.replace(/^Bearer\s+/i, '')
      const { payload } = await jwtVerify(token, current.keys, {
        issuer: current.issuer,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        ...(config.audience === undefined ? {} : { audience: typeof config.audience === 'string' ? config.audience : [...config.audience] }),
        currentDate: new Date(now()),
      })
      const scopes = resourceScopes(payload.scope)
      if (scopes.length === 0 || payload.exp === undefined) return denied(datastoreEndpoint, config.roleArn)
      return {
        authPayload: {
          iss: current.issuer,
          aud: datastoreEndpoint,
          ...(payload.iat === undefined ? {} : { iat: payload.iat }),
          nbf: payload.nbf ?? payload.iat ?? 0,
          exp: payload.exp,
          isAuthorized: true,
          ...(payload.sub === undefined ? {} : { uid: payload.sub }),
          scope: scopes.join(' '),
        },
        iamRoleARN: config.roleArn,
      }
    } catch {
      return denied(datastoreEndpoint, config.roleArn)
    }
  }

  return Object.assign(authorize, {
    prime: async (): Promise<void> => {
      await (await currentVerifier()).keys.reload()
    },
  })
}
