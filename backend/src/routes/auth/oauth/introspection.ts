// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Introspection and userinfo: what a resource server and an app ask about a
 * token they already hold.
 */

import { Elysia } from 'elysia'
import type { JwtPayload } from 'jsonwebtoken'
import { config } from '@/config'
import { validateToken } from '@/lib/auth'
import { extractBearer } from '@maxhealth.tech/mcp-http/verify'
import { tokenContextStore, type TokenContext } from '@/lib/token-context-store'
import { basicAuthHeader, clientBasicAuth } from '@/lib/http-auth'
import { readKeycloakClaims, readUnverifiedClaims } from '@/lib/jwt-claims'
import { realmRoles } from '@/lib/admin-roles'
import { authEndpointRateLimit } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { optionalString, requireRecord } from '@/lib/type-guards'
import { noStore, oauthError, type OAuthErrorBody, type ResponseControl } from '@/lib/oauth-errors'
import { hasClientAssertion, translateClientAssertion, ClientAssertionError } from '../backend-services'
import { keycloakAdapter } from '../smart-proxy-setup'
import { canReturnFhirUser, enrichIntrospection, parseScopes } from '@proxy-smart/auth'
import {
  IntrospectRequest,
  IntrospectResponse,
  UserInfoHeader,
  UserInfoResponse,
  UserInfoErrorResponse,
} from '@/schemas'
import { keycloakFetch } from '@/lib/keycloak-fetch'

type IntrospectionBody = Record<string, unknown>

/** The token response's launch context and scope, which introspection repeats (SMART 2.2 §Token Introspection). */
export const INTROSPECTED_CONTEXT = [
  'patient', 'encounter', 'fhirUser', 'fhirContext', 'intent', 'smart_style_url', 'tenant', 'need_patient_banner', 'act', 'scope',
] as const satisfies readonly (keyof TokenContext)[]

/** The request parameters a bearer caller's introspection forwards; any client credentials stay behind. */
const FORWARDED_FOR_BEARER_CALLERS = ['token', 'token_type_hint'] as const

interface KeycloakIntrospection {
  headers: Record<string, string>
  form: Record<string, string>
}

/**
 * SMART 2.2: a client authorized to introspect SHALL be able to authenticate with an
 * appropriately-scoped SMART bearer token. Such a caller may introspect any client's token, so
 * Keycloak is asked as the proxy's own introspection client, which is exempt from its audience check.
 */
async function asBearerCaller(token: string, form: Record<string, string>, set: ResponseControl): Promise<KeycloakIntrospection | OAuthErrorBody> {
  const realm = 'token introspection'
  let scopes: Set<string>
  try {
    const payload = await validateToken(token, { enforceAudience: false })
    scopes = parseScopes(optionalString(payload.scope))
  } catch {
    set.headers['WWW-Authenticate'] = `Bearer realm="${realm}", error="invalid_token"`
    return oauthError(set, 401, 'invalid_token', 'The bearer token is invalid or expired')
  }

  const required = config.smart.introspectionScope
  if (!scopes.has(required)) {
    set.headers['WWW-Authenticate'] = `Bearer realm="${realm}", error="insufficient_scope", scope="${required}"`
    return oauthError(set, 403, 'insufficient_scope', `Token introspection requires the ${required} scope`)
  }

  const authorization = proxyIntrospectionAuthorization()
  if (!authorization) {
    logger.auth.error('Bearer introspection needs KEYCLOAK_ADMIN_CLIENT_ID and KEYCLOAK_ADMIN_CLIENT_SECRET')
    return oauthError(set, 500, 'server_error', 'Token introspection is not configured for bearer callers')
  }

  const forwarded: Record<string, string> = {}
  for (const key of FORWARDED_FOR_BEARER_CALLERS) {
    if (form[key]) forwarded[key] = form[key]
  }
  return {
    headers: { Authorization: authorization },
    form: forwarded,
  }
}

/** RFC 7662 §2.1: the caller authenticates as itself; a bare client_id only names a client. */
async function introspectionCaller(
  authorization: string | undefined,
  form: Record<string, string>,
  set: ResponseControl,
): Promise<KeycloakIntrospection | OAuthErrorBody> {
  const bearer = extractBearer(authorization)
  if (bearer) return asBearerCaller(bearer, form, set)

  const basicAuth = clientBasicAuth(authorization)
  if (hasClientAssertion(form)) {
    try {
      const { clientId, proxyAssertion } = await translateClientAssertion(form.client_assertion ?? '', form.client_id)
      return { headers: {}, form: { ...form, client_assertion: proxyAssertion, client_id: clientId } }
    } catch (err) {
      if (!(err instanceof ClientAssertionError)) throw err
      return oauthError(set, err.httpStatus, err.oauthError, err.description)
    }
  }
  if (basicAuth) return { headers: { Authorization: basicAuth.header }, form }
  if (form.client_secret) return { headers: {}, form }

  set.headers['WWW-Authenticate'] = 'Basic realm="token introspection"'
  return oauthError(set, 401, 'invalid_client', 'Token introspection requires client authentication')
}

const isOAuthError = (value: KeycloakIntrospection | OAuthErrorBody): value is OAuthErrorBody => 'error' in value

/** The proxy's own introspection client, which Keycloak exempts from its audience check; undefined when unconfigured. */
function proxyIntrospectionAuthorization(): string | undefined {
  const { adminClientId, adminClientSecret } = config.keycloak
  return adminClientId && adminClientSecret
    ? basicAuthHeader(encodeURIComponent(adminClientId), encodeURIComponent(adminClientSecret))
    : undefined
}

/** Keycloak's verdict on a token, which knows whether its session still stands; a signature check cannot. */
async function introspectAsProxy(token: string, authorization: string): Promise<IntrospectionBody> {
  const resp = await keycloakFetch(keycloakAdapter.getIntrospectionUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: authorization },
    body: new URLSearchParams({ token }).toString(),
  })
  if (!resp.ok) throw new Error(`Keycloak introspection answered HTTP ${resp.status}`)
  return requireRecord(await resp.json(), 'Keycloak introspection response')
}

function invalidUserInfoToken(set: ResponseControl, description: string): OAuthErrorBody {
  set.headers['WWW-Authenticate'] = `Bearer error="invalid_token", error_description="${description}"`
  return oauthError(set, 401, 'invalid_token', description)
}

/** OpenID Connect UserInfo claims, beside the profile fields the admin UI reads. */
function userInfoClaims(payload: JwtPayload, introspected: IntrospectionBody | undefined) {
  const sub = optionalString(payload.sub) || optionalString(introspected?.sub) || ''
  const givenName = optionalString(payload.given_name)
  const familyName = optionalString(payload.family_name)
  const username = optionalString(payload.preferred_username)
  const email = optionalString(payload.email)
  const displayName = optionalString(payload.name) ||
    (givenName && familyName ? `${givenName} ${familyName}` : '') ||
    givenName || username || email || 'User'

  return {
    sub,
    given_name: givenName,
    family_name: familyName,
    preferred_username: username,
    email,
    fhirUser: optionalString(payload.fhirUser) || '',
    id: sub,
    name: [{ text: displayName }],
    username: username || '',
    firstName: givenName,
    lastName: familyName,
    roles: realmRoles(readKeycloakClaims(payload)),
  }
}

export const introspectionRoutes = new Elysia({ tags: ['authentication'] })

  // ── Introspection (delegates enrichment to @proxy-smart/auth) ─────────
  .post('/introspect', async ({ body, set, headers: requestHeaders }) => {
    noStore(set)
    const caller = await introspectionCaller(requestHeaders.authorization, body, set)
    if (isOAuthError(caller)) return caller

    const resp = await keycloakFetch(keycloakAdapter.getIntrospectionUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...caller.headers },
      body: new URLSearchParams(caller.form).toString(),
    })

    const data: IntrospectionBody = requireRecord(await resp.json(), 'Keycloak introspection response')
    set.status = resp.status

    // The token context store is authoritative (it holds the absolute fhirUser and the scope the
    // token response carried), the raw JWT claim is the fallback, and enrichIntrospection derives
    // patient from fhirUser last.
    if (data.active && body.token) {
      const claims = readUnverifiedClaims(body.token)
      const jti = typeof claims?.jti === 'string' ? claims.jti : undefined
      // Keycloak's active verdict already authorized the caller; the binding only ties the
      // stored context to the app this token was issued to.
      const issuedTo = optionalString(data.client_id)
      const storedContext = jti ? await tokenContextStore.get(jti, issuedTo) : null
      const grantsFhirUser = !storedContext?.scope || canReturnFhirUser(parseScopes(storedContext.scope))
      for (const key of INTROSPECTED_CONTEXT) {
        const value = storedContext?.[key]
        if (value !== undefined && (key !== 'fhirUser' || grantsFhirUser)) data[key] = value
      }
      if (!data.fhirUser && !data.fhir_user && typeof claims?.fhirUser === 'string') data.fhirUser = claims.fhirUser
    }

    enrichIntrospection(data)

    return data
  }, {
    transform: authEndpointRateLimit(),
    body: IntrospectRequest,
    response: { 200: IntrospectResponse },
    detail: {
      summary: 'Token Introspection',
      description: 'Validate and get information about an access token. Callers authenticate as a client (HTTP Basic, client_secret or private_key_jwt) or with a SMART bearer token carrying the introspection scope.',
      tags: ['authentication'],
    }
  })

  // ── User info ─────────────────────────────────────────────────────────
  .get('/userinfo', async ({ headers, set }) => {
    noStore(set)
    const token = extractBearer(headers.authorization)
    if (!token) {
      set.status = 401
      set.headers['WWW-Authenticate'] = `Bearer resource_metadata="${config.baseUrl}/.well-known/oauth-protected-resource"`
      return { error: 'invalid_request', error_description: 'A bearer token is required' }
    }

    let payload: JwtPayload
    try {
      payload = await validateToken(token)
    } catch {
      return invalidUserInfoToken(set, 'The access token is invalid or expired')
    }

    const authorization = proxyIntrospectionAuthorization()
    let introspected: IntrospectionBody | undefined
    if (authorization) {
      try {
        introspected = await introspectAsProxy(token, authorization)
      } catch (error) {
        logger.auth.warn('UserInfo could not ask Keycloak whether the session stands', { error })
        return oauthError(set, 503, 'temporarily_unavailable', 'The identity provider could not be reached')
      }
      if (introspected.active !== true) return invalidUserInfoToken(set, 'The session of this access token has ended')
    }

    return userInfoClaims(payload, introspected)
  }, {
    headers: UserInfoHeader,
    response: { 200: UserInfoResponse, 401: UserInfoErrorResponse, 503: UserInfoErrorResponse },
    detail: {
      summary: 'OpenID Connect UserInfo',
      description: 'The OpenID Connect UserInfo claims of the bearer token, with the profile fields the admin UI reads. A token whose Keycloak session has ended is refused.',
      tags: ['authentication'],
      security: [{ BearerAuth: [] }],
    }
  })
