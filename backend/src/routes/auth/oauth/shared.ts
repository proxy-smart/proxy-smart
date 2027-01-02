// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { logger } from '@/lib/logger'
import { getAllServers, ensureServersInitialized, fhirResourceUrlFor, type FHIRServerInfo } from '@/lib/fhir-server-store'
import { getRuntimeAccessControlConfig } from '@/lib/runtime-config'
import { oauthMetricsLogger } from '@/lib/oauth-metrics-logger'
import { identitiesForPerson } from '@/lib/consent/person-resolver'
import { normalizeFhirUser } from '@/lib/patient-context'
import { relativeCandidate } from '@/lib/related-person'
import { upstreamFetch } from '@/lib/upstream-fetch'
import { optionalString } from '@/lib/type-guards'
import { getAdminClient } from '@/lib/kc-admin-factory'
import { findSessionUserId } from '@/lib/kc-session-resolver'
import { getClientUserRestrictions, getSmartClientConfig } from '@/lib/smart-client-config-cache'
import { resourceAudienceResolver } from '@/lib/resource-audience'
import { serversBoundTo } from '@/lib/fhir-audience-binding'
import { fhirVersionToSemver } from '@/lib/fhir-utils'
import type { AuthorizationDetailType } from '@/schemas'
import { accountClaims, checkUserRestrictions, restrictsAnyone } from '@/lib/client-user-restrictions'
import {
  type CallbackHandlerDeps,
  type IdentityCandidate,
  type LaunchSession,
} from '@proxy-smart/auth'
import { hostMatchesDomain, trimTrailingSlashes } from '@proxy-smart/guards'
import { keycloakFetch } from '@/lib/keycloak-fetch'

export interface AuthorizationDetailsInput {
  aud: unknown
  patient?: string
  /** The FHIR base the authorization was requested for, which the top-level patient belongs to. */
  resource?: string
}

/**
 * RFC 9396 details naming the FHIR servers the token is bound to. With a launch patient only its own server is
 * named: SMART lets an entry without `patient` inherit the top-level one, and logical ids are server-local.
 */
export async function generateAuthorizationDetails({ aud, patient, resource }: AuthorizationDetailsInput): Promise<AuthorizationDetailType[] | undefined> {
  try {
    await ensureServersInitialized()
    const bound = await serversBoundTo(aud, await getAllServers())
    const patientServer = resource ? await findFhirServerForBase(resource) : bound.length === 1 ? bound[0] : null
    const located = patient ? bound.filter((server) => server.identifier === patientServer?.identifier) : bound
    const details = located.map((server): AuthorizationDetailType => ({
      type: 'smart_on_fhir',
      locations: [fhirResourceUrlFor(server)],
      fhirVersions: [fhirVersionToSemver(server.metadata.fhirVersion)],
      ...(patient && { patient }),
    }))
    return details.length > 0 ? details : undefined
  } catch (error) {
    logger.auth.warn('Failed to generate authorization details from token', { error })
    return undefined
  }
}

export async function isKeycloakReachable(): Promise<boolean> {
  if (!config.keycloak.baseUrl || !config.keycloak.realm) return true
  try {
    const url = `${config.keycloak.baseUrl}/realms/${config.keycloak.realm}`
    const resp = await keycloakFetch(url, { method: 'GET', signal: AbortSignal.timeout(3000) })
    return resp.ok
  } catch {
    return false
  }
}

/**
 * The configured FHIR server whose proxy base `{baseUrl}/{name}/{server}/{version}` this URL is,
 * a trailing slash aside. Null for anything else, including a path below a base.
 */
export async function findFhirServerForBase(url: string): Promise<FHIRServerInfo | null> {
  const wanted = trimTrailingSlashes(url)
  await ensureServersInitialized()
  const servers = await getAllServers()
  return servers.find((s) => config.fhir.supportedVersions.some((v) => wanted === `${config.baseUrl}/${config.name}/${s.identifier}/${v}`)) ?? null
}

/** Validate aud/resource against known FHIR servers, MCP endpoint, and external allowlist */
export async function validateAudience(aud: string): Promise<string | null> {
  const baseUrl = config.baseUrl
  const fhirBasePrefix = `${baseUrl}/${config.name}/`
  const mcpEndpoint = `${baseUrl}${config.mcp.path}`

  if (aud === mcpEndpoint || aud.startsWith(mcpEndpoint + '/')) return null

  // A FHIR audience is the base of a server that exists, not anything under the proxy name.
  if (await findFhirServerForBase(aud)) return null

  // A leading '.' matches the apex and every subdomain.
  const { externalAudiences } = getRuntimeAccessControlConfig()
  const matchesExternal = externalAudiences.some(allowed => {
    if (allowed.startsWith('.')) {
      try {
        return hostMatchesDomain(new URL(aud).hostname, allowed)
      } catch {
        return false
      }
    }
    return aud === allowed || aud.startsWith(allowed + '/') || aud.startsWith(allowed + '?')
  })
  if (matchesExternal) return null

  logger.auth.warn('Authorize rejected — aud/resource does not match any known endpoint', {
    aud, expectedPrefix: fhirBasePrefix, mcpEndpoint, externalAudiences,
  })
  return 'aud does not name a FHIR server or other resource this proxy serves'
}

/** RFC 8707: a resource named besides aud must be a registered resource server the admin gave this app as an audience. */
export async function validateAdditionalResource(clientId: string, resource: string): Promise<string | null> {
  const audience = await resourceAudienceResolver.audienceFor(resource)
  if (!audience) return `No resource server is registered for ${resource}`
  const { audienceClients = [] } = await getSmartClientConfig(clientId)
  if (audienceClients.includes(audience) || audienceClients.includes(resource)) return null
  logger.auth.warn('Authorize rejected — resource not granted to the client', { clientId, resource })
  return `This app is not granted tokens for ${resource}`
}

async function admitsRelatives(clientId: string): Promise<boolean> {
  const { allowedFhirUserTypes } = await getClientUserRestrictions(clientId)
  return allowedFhirUserTypes.length === 0 || allowedFhirUserTypes.includes('RelatedPerson')
}

/** The patients these relatives still act for; one that cannot be read is left out unless nothing else remains to offer. */
async function relativeCandidates(references: string[], server: FHIRServerInfo, hasOthers: boolean): Promise<IdentityCandidate[]> {
  const ctx = { serverUrl: server.url, serverName: server.identifier, authHeader: '', upstreamFetch }
  const reads = await Promise.allSettled(references.map((reference) => relativeCandidate(ctx, reference)))
  const candidates = reads.flatMap((read) => (read.status === 'fulfilled' && read.value ? [read.value] : []))
  const failed = reads.find((read) => read.status === 'rejected')
  if (failed) {
    logger.auth.warn('Could not read whom a user acts for', { server: server.name, error: String(failed.reason) })
    if (!hasOthers && candidates.length === 0) throw failed.reason
  }
  return candidates
}

/**
 * The identities behind a `Person` fhirUser, or the patient a `RelatedPerson` one acts for. Read upstream with no bearer — no token exists
 * yet, and the proxy is the one asking. A launch naming no server throws, which defers the choice.
 */
export const resolveIdentities = async (session: LaunchSession): Promise<IdentityCandidate[]> => {
  if (!session.fhirUser) return []

  // Throws rather than answering []: an empty answer means the Person links to nobody.
  const serverInfo = session.aud ? await findFhirServerForBase(session.aud) : null
  if (!serverInfo) throw new Error('The launch names no FHIR server to read the Person from')

  const fhirUser = normalizeFhirUser(session.fhirUser)
  const linked = fhirUser.startsWith('RelatedPerson/')
    ? [{ reference: fhirUser, resourceType: 'RelatedPerson' as const }]
    : await identitiesForPerson(session.fhirUser, serverInfo.url, serverInfo.identifier)
  const own = linked.flatMap(({ reference, resourceType }) => (resourceType === 'RelatedPerson' ? [] : [{ reference, resourceType }]))
  const relatives = linked.flatMap(({ reference, resourceType }) => (resourceType === 'RelatedPerson' ? [reference] : []))
  if (relatives.length === 0 || !await admitsRelatives(session.clientId)) return own
  return [...own, ...await relativeCandidates(relatives, serverInfo, own.length > 0)]
}

const CLINICIAN_IDENTITIES: readonly string[] = ['Practitioner', 'PractitionerRole']

/**
 * Refuses, while the user is still in the browser, someone the client does not admit. Whatever it cannot
 * establish here it admits, and the token endpoint, which checks every grant, decides.
 */
export const admitUser: NonNullable<CallbackHandlerDeps['admitUser']> = async (session, params) => {
  if (!params.session_state) return null
  try {
    // The sign-in's acr reaches only the issued token, so the token endpoint checks it.
    const restrictions = { ...await getClientUserRestrictions(session.clientId), requiredAcr: undefined }
    if (!restrictsAnyone(restrictions)) return null
    const admin = await getAdminClient()
    const userId = admin ? await findSessionUserId(admin, session.clientId, params.session_state) : null
    const claims = userId ? await accountClaims(userId, session.clientId) : null
    if (!claims) return null
    const outcome = await checkUserRestrictions(claims, {
      restrictions: async () => restrictions,
      linkedIdentity: async (fhirUser, patientFacing) => {
        const wanted = patientFacing ? ['Patient'] : CLINICIAN_IDENTITIES
        return (await resolveIdentities({ ...session, fhirUser })).find((identity) => wanted.includes(identity.resourceType))?.reference
      },
      linksRelative: async (fhirUser) =>
        (await resolveIdentities({ ...session, fhirUser })).some((identity) => identity.resourceType === 'RelatedPerson'),
    })
    return !outcome.allowed && outcome.status === 400 ? { error: 'access_denied', error_description: outcome.description } : null
  } catch (error) {
    logger.auth.warn('Could not check at the callback whether the client admits the user', {
      clientId: session.clientId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/** Elysia `parse` for the form-encoded token endpoints. */
export async function parseFormBody(
  { request, contentType }: { request: Request; contentType?: string },
): Promise<Record<string, string> | undefined> {
  const mediaType = contentType?.split(';')[0]?.trim()
  if (mediaType !== 'application/x-www-form-urlencoded') return undefined

  const text = await request.text()
  return Object.fromEntries(new URLSearchParams(text).entries())
}

type RequestHeaders = Record<string, string | undefined>

/** Sent by a status page that redeems a made-up code to prove a confidential client can still sign in. */
export const SIGN_IN_CHECK_HEADER = 'sign-in-check'

export function claimsSignInCheck(headers: RequestHeaders, grantType: string | undefined): boolean {
  return grantType === 'authorization_code' && headers[SIGN_IN_CHECK_HEADER] !== undefined
}

/** The expected answer to such a check: the client authenticated and only the made-up code was refused. */
export function isSignInHealthCheck(input: { headers: RequestHeaders, grantType: string | undefined, clientAuthenticated: boolean, data: Record<string, unknown> }): boolean {
  return claimsSignInCheck(input.headers, input.grantType)
    && input.clientAuthenticated
    && input.data.error === 'invalid_grant'
}

/** OIDC Core 3.1.2.6: a provider's answers to prompt=none when it would have to ask the user. The app then signs in as usual. */
const SILENT_SIGN_IN_ANSWERS: ReadonlySet<unknown> = new Set(['login_required', 'interaction_required', 'consent_required', 'account_selection_required'])

/** One OAuth flow step for the monitoring dashboard. Never throws: a metrics failure must not fail the response. */
export async function logOAuthEvent(input: {
  type: 'authorization' | 'token'
  path: string
  method?: 'GET' | 'POST'
  clientId: string
  grantType: string
  scope?: string
  status: number
  responseTime: number
  headers: RequestHeaders
  ipAddress?: string
  data: Record<string, unknown>
  actorChain?: string[]
}): Promise<void> {
  const { type, path, method = 'POST', clientId, grantType, scope, status, responseTime, headers, ipAddress, data, actorChain } = input
  const declinedSilently = type === 'authorization' && SILENT_SIGN_IN_ANSWERS.has(data.error)
  const failed = status >= 400 || (Boolean(data.error) && !declinedSilently)

  try {
    await oauthMetricsLogger.logEvent({
      type,
      status: failed ? 'error' : 'success',
      clientId,
      clientName: clientId,
      scopes: scope ? scope.split(' ') : [],
      grantType,
      ...(actorChain && { actorChain }),
      responseTime,
      ipAddress: ipAddress ?? 'unknown',
      userAgent: headers['user-agent'] || 'unknown',
      errorMessage: optionalString(data.error_description),
      errorCode: optionalString(data.error),
      tokenType: optionalString(data.token_type),
      expiresIn: typeof data.expires_in === 'number' ? data.expires_in : undefined,
      refreshToken: Boolean(data.refresh_token),
      requestDetails: {
        path,
        method,
        headers: {
          'content-type': headers['content-type'] || '',
          'user-agent': headers['user-agent'] || '',
        },
      },
    })
  } catch (logError) {
    logger.auth.error('Failed to log OAuth event', { logError })
  }
}
