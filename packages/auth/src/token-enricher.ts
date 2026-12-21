// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * @proxy-smart/auth — Token Enricher
 *
 * After the IdP returns a token response, enriches it with SMART launch context:
 *   - Session-based context (EHR launch / patient picker)
 *   - fhirUser derivation from token claims
 *   - Scope-gated output per SMART 2.2.0 Section 2.0.7
 * The granted scope is the IdP's; the enricher never rewrites it.
 */

import type {
  LaunchSession,
  SmartProxyConfig,
  SmartProxyLogger,
  TokenEnrichment,
  TokenPayload,
} from './types'
import type { ILaunchContextStore } from './stores/interface'
import {
  canReturnPatient,
  canReturnEncounter,
  canReturnFhirUser,
  parseScopes,
} from './smart-scopes'
import { extractPatientFromFhirUser, getFhirUserResourceType } from './fhir-user'
import { DEFAULT_CALLBACK_PATH } from './redirect-uri'
import { hashAuthCode } from './auth-code'
import { trimTrailingSlashes } from '@proxy-smart/guards'

export interface TokenEnricherDeps {
  config: SmartProxyConfig
  store: ILaunchContextStore
  logger?: SmartProxyLogger
}

export interface TokenEnrichInput {
  /** Decoded access token payload */
  tokenPayload: TokenPayload
  /** The client_id from the token request */
  clientId?: string
  /** The redirect_uri from the token request */
  redirectUri?: string
  /** The authorization code being exchanged; a refresh carries none and matches no session */
  code?: string
  /** Granted scope string (from IdP response or request) */
  grantedScope?: string
}

/** The launch session a token exchange belongs to, found by the authorization code it carries. */
async function findCodeSession(
  store: ILaunchContextStore,
  clientId: string | undefined,
  clientRedirectUri: string | undefined,
  code: string | undefined,
): Promise<[string, LaunchSession] | null> {
  if (!clientId || !code) return null
  const found = await store.findByAuthCode(hashAuthCode(code))
  if (!found) return null
  const [, session] = found
  const sameRequest = session.clientId === clientId && (!clientRedirectUri || session.clientRedirectUri === clientRedirectUri)
  return sameRequest ? found : null
}

const isPerson = (fhirUser: string | undefined) => !!fhirUser && getFhirUserResourceType(fhirUser) === 'Person'

/** The identity the callback settled a Person token on, by request or in the identity picker. */
function identityChosenFor(tokenFhirUser: string | undefined, sessionFhirUser: string | undefined): string | undefined {
  if (!isPerson(tokenFhirUser) || !sessionFhirUser || isPerson(sessionFhirUser)) return undefined
  return getFhirUserResourceType(sessionFhirUser) ? sessionFhirUser : undefined
}

/** The identity this sign-in settled on: the Person's choice, else the session's own identity for this very account. */
function identityIssuedFor(tokenPayload: TokenPayload, session: LaunchSession): string | undefined {
  const chosen = identityChosenFor(tokenPayload.fhirUser, session.fhirUser)
  if (chosen || tokenPayload.fhirUser || !session.fhirUser) return chosen
  const account = session.launchSub ?? session.userSub
  return account !== undefined && account === tokenPayload.sub ? session.fhirUser : undefined
}

/**
 * Enrich a token response with SMART launch context.
 *
 * Looks up the session store, applies scope-gated enrichment, and consumes the session.
 * Returns only the enrichment fields to add to the token response — the caller merges them.
 */
export async function enrichTokenResponse(
  input: TokenEnrichInput,
  deps: TokenEnricherDeps,
): Promise<TokenEnrichment> {
  const { store, logger } = deps
  const enrichment: TokenEnrichment = {}

  const grantedScopes = parseScopes(input.grantedScope)

  // ── Session lookup by the authorization code being exchanged ──────────
  let sessionContext: LaunchSession | null = null
  {
    const found = await findCodeSession(store, input.clientId, input.redirectUri, input.code)
    if (found) {
      const [key, session] = found
      await store.delete(key)
      const launchUser = session.launchSub
      if (launchUser && launchUser !== input.tokenPayload.sub) {
        logger?.warn('Token enrichment: launch context issued to a different user, not applied', {
          key: key.slice(0, 8) + '...',
          clientId: session.clientId,
        })
      } else {
        sessionContext = session
        logger?.info('Token enrichment: resolved session context', {
          key: key.slice(0, 8) + '...',
          patient: session.patient,
          encounter: session.encounter,
          clientId: session.clientId,
        })
      }
    }
  }

  // ── Apply session context (priority source) ───────────────────────────
  if (sessionContext) {
    const chosenIdentity = identityChosenFor(input.tokenPayload.fhirUser, sessionContext.fhirUser)
    if (chosenIdentity && canReturnFhirUser(grantedScopes)) {
      enrichment.fhirUser = chosenIdentity
    }
    const issuedFhirUser = identityIssuedFor(input.tokenPayload, sessionContext)
    if (issuedFhirUser) enrichment.issuedFhirUser = issuedFhirUser
    if (sessionContext.patient && canReturnPatient(grantedScopes)) {
      // SMART STU 2.2 §2.0.13: patient context is the logical ID only (no resource type prefix)
      enrichment.patient = sessionContext.patient.replace(/^Patient\//, '')
    }
    if (sessionContext.encounter && canReturnEncounter(grantedScopes)) {
      // SMART STU 2.2: encounter context is the logical ID only
      enrichment.encounter = sessionContext.encounter.replace(/^Encounter\//, '')
    }
    if (sessionContext.intent) {
      enrichment.intent = sessionContext.intent
    }
    if (sessionContext.smartStyleUrl) {
      enrichment.smart_style_url = sessionContext.smartStyleUrl
    }
    if (sessionContext.tenant) {
      enrichment.tenant = sessionContext.tenant
    }
    if (sessionContext.needPatientBanner !== undefined) {
      enrichment.need_patient_banner = sessionContext.needPatientBanner
    }
    if (sessionContext.fhirContext) {
      try {
        enrichment.fhirContext = JSON.parse(sessionContext.fhirContext)
      } catch { /* ignore parse errors */ }
    }
    if (sessionContext.appContext !== undefined) {
      enrichment.appContext = sessionContext.appContext
    }
  }

  // ── Derive patient from fhirUser (spec-compliant fallback) ────────────
  if (!enrichment.patient && canReturnPatient(grantedScopes)) {
    const fhirUser = input.tokenPayload.fhirUser
    if (fhirUser) {
      const patientId = extractPatientFromFhirUser(fhirUser)
      if (patientId) enrichment.patient = patientId
    }
  }

  return enrichment
}

export interface CodeRedemption {
  clientId: string | undefined
  redirectUri: string | undefined
  code: string | undefined
}

export type CodeRedemptionCheck =
  | { ok: true }
  | { ok: false; error: 'invalid_grant'; description: string }

function sameEndpoint(a: string, b: string): boolean {
  try {
    const left = new URL(a)
    const right = new URL(b)
    const path = (url: URL) => trimTrailingSlashes(url.pathname)
    return left.origin === right.origin && path(left) === path(right)
  } catch {
    return false
  }
}

/** True when `uri` names this proxy's own authorization callback. */
export function isProxyCallbackUri(uri: string, config: SmartProxyConfig): boolean {
  return sameEndpoint(uri, `${config.baseUrl}${config.callbackPath ?? DEFAULT_CALLBACK_PATH}`)
}

/**
 * RFC 6749 §4.1.3 for codes the proxy intercepted. Keycloak only ever saw the proxy callback, so
 * the app's own redirect_uri is compared here; a code the proxy never forwarded is left to the IdP.
 */
export async function verifyCodeRedemption(input: CodeRedemption, deps: TokenEnricherDeps): Promise<CodeRedemptionCheck> {
  const { config, store } = deps
  if (input.redirectUri && isProxyCallbackUri(input.redirectUri, config)) {
    return { ok: false, error: 'invalid_grant', description: 'redirect_uri does not match the authorization request' }
  }
  if (!input.code) return { ok: true }

  const intercepted = await store.findByAuthCode(hashAuthCode(input.code))
  if (!intercepted) return { ok: true }

  const [, session] = intercepted
  if (session.clientId !== input.clientId) {
    return { ok: false, error: 'invalid_grant', description: 'The authorization code was issued to another client' }
  }
  if (session.clientRedirectUri !== input.redirectUri) {
    return { ok: false, error: 'invalid_grant', description: 'redirect_uri does not match the authorization request' }
  }
  return { ok: true }
}

/**
 * Rewrite the redirect_uri for the IdP token exchange.
 *
 * When the proxy intercepted the callback, the IdP expects OUR callback URI,
 * not the client's. This function checks if a session exists and returns
 * the rewritten URI, or null if no rewrite is needed.
 */
export async function getRewrittenRedirectUri(
  clientId: string | undefined,
  clientRedirectUri: string | undefined,
  code: string | undefined,
  deps: TokenEnricherDeps,
): Promise<string | null> {
  if (!clientRedirectUri) return null

  const { store, config, logger } = deps
  const callbackPath = config.callbackPath ?? DEFAULT_CALLBACK_PATH

  const matchingSession = await findCodeSession(store, clientId, clientRedirectUri, code)

  if (matchingSession) {
    const proxyCallbackUri = `${config.baseUrl}${callbackPath}`
    logger?.debug('Token: rewrote redirect_uri for SMART session', {
      original: clientRedirectUri,
      rewritten: proxyCallbackUri,
    })
    return proxyCallbackUri
  }

  return null
}

/**
 * Resolve the requested resource audience captured for a SMART session at the
 * token endpoint, so it can be re-sent to Keycloak as the RFC 8707 `resource`
 * parameter (must match the value sent at /authorize, else Keycloak returns
 * invalid_target / not-matching). Returns null when no SMART session matches or
 * the session carried no aud.
 */
export async function getSessionAudience(
  clientId: string | undefined,
  clientRedirectUri: string | undefined,
  code: string | undefined,
  deps: TokenEnricherDeps,
): Promise<string | null> {
  return (await codeSession(clientId, clientRedirectUri, code, deps))?.aud ?? null
}

/** The RFC 8707 resources the code's authorization named besides its `aud`; read before the code is redeemed. */
export async function getSessionResources(
  clientId: string | undefined,
  clientRedirectUri: string | undefined,
  code: string | undefined,
  deps: TokenEnricherDeps,
): Promise<string[]> {
  return (await codeSession(clientId, clientRedirectUri, code, deps))?.resources ?? []
}

async function codeSession(
  clientId: string | undefined,
  clientRedirectUri: string | undefined,
  code: string | undefined,
  deps: TokenEnricherDeps,
): Promise<LaunchSession | null> {
  if (!clientRedirectUri) return null
  return (await findCodeSession(deps.store, clientId, clientRedirectUri, code))?.[1] ?? null
}
