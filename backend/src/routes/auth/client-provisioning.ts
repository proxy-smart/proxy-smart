// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** What every self-onboarded client passes before Keycloak holds it, whether it registered (RFC 7591) or is named by its metadata document. */

import type KcAdminClient from '@keycloak/keycloak-admin-client'
import { checkExternalUrl, isScopeGranted } from '@proxy-smart/auth'
import { logger } from '@/lib/logger'
import { outboundUrlPolicy } from '@/lib/url-validation'
import { isJwks } from '@/lib/client-jwks'
import { parseResourceScope } from '@/lib/smart-scope-grants'
import { ensureScopeMappers, SMART_SCOPE_MAPPERS } from '@/lib/smart-scope-mappers'
import { addClientScopesByName, assignResourceIndicatorsScope, assignStandardOidcScopes, ensureScopesExist } from '@/lib/smart-client-enrichment'
import { getAllServers } from '@/lib/fhir-server-store'
import { getServerCapabilities } from '@/lib/fhir-capabilities'
import {
  KEYCLOAK_BUILTIN_DEFAULT_SCOPES,
  STANDARD_OIDC_DEFAULT_SCOPES,
  STANDARD_OIDC_OPTIONAL_SCOPES,
} from '@/lib/oauth-scopes'
import type { ClientRegistrationRequestType, ClientRegistrationSettingsType } from '@/schemas'
import {
  classifyRegistration,
  redirectUriMatchesPatterns,
  redirectUriRejection,
  usesAuthorizationCode,
  type DcrClientKind,
} from './dcr-client'

export type RegistrationVetting =
  | { ok: true; kind: DcrClientKind; authorizationCode: boolean; grantedScope?: string }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata'; error_description: string }

const refuse = (error: 'invalid_redirect_uri' | 'invalid_client_metadata', error_description: string): RegistrationVetting =>
  ({ ok: false, error, error_description })

/** The registration policy an operator set; whether registration is open at all is the caller's question. */
export async function vetRegistration(
  body: ClientRegistrationRequestType,
  settings: ClientRegistrationSettingsType,
  clientId: string,
): Promise<RegistrationVetting> {
  const kind = classifyRegistration(body)
  const authorizationCode = usesAuthorizationCode(body, kind)

  if (authorizationCode && body.redirect_uris.length === 0) return refuse('invalid_redirect_uri', 'At least one redirect_uri is required')
  if (body.redirect_uris.length > settings.maxRedirectUris) {
    return refuse('invalid_redirect_uri', `Maximum ${settings.maxRedirectUris} redirect URIs allowed`)
  }
  const redirectRejection = redirectUriRejection(body.redirect_uris, settings.requireHttps)
  if (redirectRejection) return refuse('invalid_redirect_uri', redirectRejection)
  if (body.redirect_uris.some((uri) => !redirectUriMatchesPatterns(uri, settings.allowedRedirectUriPatterns))) {
    return refuse('invalid_redirect_uri', 'One or more redirect URIs do not match allowed patterns')
  }

  if (settings.requireTermsOfService && !body.tos_uri) return refuse('invalid_client_metadata', 'Terms of service URI is required')
  if (settings.requirePrivacyPolicy && !body.policy_uri) return refuse('invalid_client_metadata', 'Privacy policy URI is required')

  // jwks_uri is fetched server-side at token time; refuse internal hosts before it is stored.
  if (body.jwks_uri) {
    const jwksUriCheck = await checkExternalUrl(body.jwks_uri, outboundUrlPolicy)
    if (!jwksUriCheck.valid) {
      logger.admin.warn('Rejected client with SSRF-suspect jwks_uri', { jwksUri: body.jwks_uri, reason: jwksUriCheck.reason })
      return refuse('invalid_client_metadata', `jwks_uri rejected: ${jwksUriCheck.reason}`)
    }
  }
  if (body.jwks && !isJwks(body.jwks)) return refuse('invalid_client_metadata', 'jwks must be a JWK Set with a keys array')

  if (kind === 'public' && !settings.allowPublicClients) return refuse('invalid_client_metadata', 'Public clients are not allowed')
  if (kind === 'confidential' && !settings.allowConfidentialClients) return refuse('invalid_client_metadata', 'Confidential clients are not allowed')
  if (kind === 'backend-service' && !settings.allowBackendServices) return refuse('invalid_client_metadata', 'Backend service clients are not allowed')

  // RFC 7591 §2: the server MAY grant fewer scopes than requested, and registers a default set when none is named.
  const requested = body.scope?.trim() ? body.scope.trim().split(/\s+/) : settings.allowedScopes
  const granted = requested.filter((scope) => isRegistrableScope(scope, settings))
  const refused = requested.filter((scope) => !granted.includes(scope))
  if (refused.length > 0) logger.admin.info('Registration granted fewer scopes than requested', { clientId, refused })

  return { ok: true, kind, authorizationCode, grantedScope: granted.join(' ') || undefined }
}

/** Allowed as listed or covered by an allowed wildcard; `system/` only while backend services may register. */
function isRegistrableScope(scope: string, settings: ClientRegistrationSettingsType): boolean {
  if (parseResourceScope(scope)?.context === 'system' && !settings.allowBackendServices) return false
  return isScopeGranted(scope, new Set(settings.allowedScopes))
}

/** Resource types some configured FHIR server declares in its CapabilityStatement. */
async function servedResourceTypes(): Promise<ReadonlySet<string>> {
  const types = new Set<string>()
  for (const server of await getAllServers()) {
    const capabilities = await getServerCapabilities(server.url, server.identifier)
    for (const type of capabilities?.resources.keys() ?? []) types.add(type)
  }
  return types
}

/** A granted scope the realm lacks is created when its resource type is `*` or one a FHIR server serves, so a request cannot fill the realm. */
async function provisionMissingScopes(
  admin: KcAdminClient,
  names: string[],
  realmScopes: { id?: string; name?: string }[],
  served: () => Promise<ReadonlySet<string>>,
): Promise<{ id?: string; name?: string }[]> {
  const missing = names.filter((name) => !realmScopes.some((scope) => scope.name === name))
  if (missing.length === 0) return realmScopes
  const specificType = (name: string) => {
    const resourceType = parseResourceScope(name)?.resourceType
    return resourceType === '*' ? undefined : resourceType
  }
  const types = missing.some((name) => specificType(name)) ? await served() : new Set<string>()
  const creatable = missing.filter((name) => {
    const resourceType = specificType(name)
    return resourceType === undefined || types.has(resourceType)
  })
  return ensureScopesExist(admin, creatable, realmScopes)
}

/** Default OIDC and resource-indicator scopes, and any granted extras as OPTIONAL so the user must ask for them. */
export async function configureClientScopes(
  admin: KcAdminClient,
  id: string,
  clientId: string,
  grantedScope: string | undefined,
  served: () => Promise<ReadonlySet<string>> = servedResourceTypes,
): Promise<void> {
  try {
    const allClientScopes = await admin.clientScopes.find()
    await assignStandardOidcScopes(admin, id, clientId, allClientScopes)
    // RFC 8707: without it, token exchange with a resource param fails with invalid_target.
    await assignResourceIndicatorsScope(admin, id, clientId, allClientScopes)
    if (!grantedScope) return

    const baseline = new Set<string>([
      ...KEYCLOAK_BUILTIN_DEFAULT_SCOPES,
      ...STANDARD_OIDC_DEFAULT_SCOPES,
      ...STANDARD_OIDC_OPTIONAL_SCOPES,
    ])
    const extras = grantedScope.split(' ').filter((name) => name && !baseline.has(name))
    const realmScopes = await provisionMissingScopes(admin, extras, allClientScopes, served)
    const unprovisioned = extras.filter((name) => !realmScopes.some((scope) => scope.name === name && scope.id))
    if (unprovisioned.length > 0) logger.admin.info('Granted scopes have no Keycloak client scope, not attached', { clientId, unprovisioned })
    await addClientScopesByName(admin, id, clientId, extras, realmScopes, 'optional')
    for (const scope of realmScopes) {
      if (scope.id && scope.name && SMART_SCOPE_MAPPERS[scope.name] && extras.includes(scope.name)) {
        await ensureScopeMappers(admin, scope.id, scope.name)
      }
    }
  } catch (scopeError) {
    logger.admin.warn('Failed to configure client scopes', { clientId, error: scopeError })
  }
}
