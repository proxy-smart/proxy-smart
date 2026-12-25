// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Startup orchestration: what gets reconciled, in what order, and why.
 *
 * Each step lives in its own module here; this file is the running order. It is
 * deliberately fail-soft — the landing page, admin UI and docs all work without
 * Keycloak, and auth-dependent routes degrade to friendly errors — so a step
 * that cannot complete logs and startup continues.
 */

import { config } from '../config'
import { logger } from '../lib/logger'
import { refreshCorsOrigins } from '../lib/cors-origins'
import { resolveKcRealmIssuer } from '../lib/proxy-signing'
import { checkKeycloakConnection } from './keycloak-connection'
import { initializeFhirServers } from './fhir-servers'
import { ensureProxySigningIdp } from './federated-jwt'
import { ensureTrustedEmailFirstBrokerLogin } from './broker-flows'
import { ensureUpstreamAcr } from '../lib/upstream-acr'
import {
  ensureDefaultRoleComposites,
  ensureProductAdminRole,
  ensureKeycloakEventLogging,
  ensureKeycloakSmtp,
  ensureLoginTheme,
  ensureOrganizationsEnabled,
  ensureUserProfileAttributes,
} from './realm-settings'
import {
  ensurePostLogoutRedirectUris,
  ensureSystemClients,
  loadRuntimeConfigEagerly,
} from './clients'
import { currentTenant } from '../lib/tenant-context'
import { startMonitoringJournals } from '../lib/monitoring-journals'
import { retryAsync } from '../lib/resilience/retry'

export { isKeycloakAccessible, checkKeycloakConnection } from './keycloak-connection'
export { initializeFhirServers, displayServerEndpoints } from './fhir-servers'
export { ensurePostLogoutRedirectUris, ensureSystemClients, loadRuntimeConfigEagerly } from './clients'
export { ensureProxySigningIdp } from './federated-jwt'

async function initializeKeycloak(): Promise<void> {
  logger.keycloak.info('Initializing Keycloak connection...')
  logger.keycloak.info(`Keycloak Server: ${config.keycloak.baseUrl}`)
  logger.keycloak.info(`Realm: ${config.keycloak.realm}`)
  logger.keycloak.info(`JWKS URI: ${config.keycloak.jwksUri}`)

  await checkKeycloakConnection()

  // Canonical realm issuer first: it respects KC_HOSTNAME, and the steps below
  // write URLs derived from it.
  await resolveKcRealmIssuer()

  await ensureProxySigningIdp()
  await ensureTrustedEmailFirstBrokerLogin()
  await ensureUpstreamAcr()
  await ensureKeycloakEventLogging()
  await ensureKeycloakSmtp()
  await ensurePostLogoutRedirectUris()
  await refreshCorsOrigins()
  await loadRuntimeConfigEagerly()
  await ensureOrganizationsEnabled()
  await ensureDefaultRoleComposites()
  await ensureProductAdminRole()
  await ensureLoginTheme()
  await ensureUserProfileAttributes()
  await ensureSystemClients()

  // Brand display name is managed via the admin branding API (PUT /admin/branding),
  // which syncs displayName + displayNameHtml to the realm. Not reconciled here,
  // so a startup never overwrites what an admin set.
}

function reportInitializationFailure(error: unknown): void {
  if (error instanceof Error && error.message.includes('Keycloak connection verification failed')) {
    logger.server.warn('🔐 Keycloak connection failed — server will start with limited authentication')
    logger.server.warn(`   Keycloak URL: ${config.keycloak.baseUrl}`)
    logger.server.warn(`   Realm: ${config.keycloak.realm}`)
    logger.server.warn(`   JWKS: ${config.keycloak.jwksUri}`)
    logger.server.warn('')
    logger.server.warn('🔍 Keycloak troubleshooting:')
    logger.server.warn(`   1. Check if Keycloak is running at: ${config.keycloak.baseUrl}`)
    logger.server.warn(`   2. Verify realm "${config.keycloak.realm}" exists`)
    logger.server.warn(`   3. Test JWKS endpoint: ${config.keycloak.jwksUri}`)
    logger.server.warn('   4. Check network connectivity and firewall settings')
    logger.server.warn('   5. Configure Keycloak in the admin UI once the server is running')
    logger.server.warn('')
    return
  }

  logger.server.error('❌ Server initialization failed', {
    error: error instanceof Error
      ? { message: error.message, stack: error.stack, name: error.name, cause: error.cause }
      : String(error),
    initializationStep: 'Unknown',
    config: {
      keycloak: {
        isConfigured: config.keycloak.isConfigured,
        baseUrl: config.keycloak.baseUrl,
        realm: config.keycloak.realm,
        jwksUri: config.keycloak.jwksUri,
      },
      fhir: {
        serverBases: config.fhir.serverBases,
      },
    },
    timestamp: new Date().toISOString(),
  })

  logger.server.warn('⚠️  Server initialization had issues; serving now and retrying in the background')
}

/** Brings the current realm in line: Keycloak clients, scopes and runtime settings, then its FHIR servers. Inside runInTenant it sets up that tenant. */
export async function reconcileRealm(): Promise<boolean> {
  try {
    if (config.keycloak.isConfigured) {
      await initializeKeycloak()
    } else {
      logger.keycloak.warn('Keycloak not configured - authentication features will be limited')
      logger.keycloak.warn('Configure Keycloak settings in the admin UI to enable full functionality')
    }

    await initializeFhirServers()
    if (currentTenant()) await startMonitoringJournals()
    return true
  } catch (error) {
    reportInitializationFailure(error)
    return false
  }
}

const RETRY_BASE_DELAY_MS = 15_000
const RETRY_MAX_DELAY_MS = 300_000

export interface InitializeServerOptions {
  attempt?: () => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

/**
 * Initialize all server components (Keycloak + FHIR servers). Returns after the first attempt; every step is
 * idempotent, so a failed one keeps retrying in the background with jittered backoff, since Keycloak may still be starting.
 */
export async function initializeServer(options: InitializeServerOptions = {}): Promise<void> {
  logger.server.info('Starting Proxy Smart...')
  const attempt = options.attempt ?? reconcileRealm
  let firstDone = (): void => {}
  const first = new Promise<void>((resolve) => { firstDone = resolve })
  const reconciled = retryAsync(async (n) => {
    try {
      if (!(await attempt())) throw new Error('Startup reconciliation incomplete')
      if (n > 1) logger.server.info('Startup reconciliation completed', { attempts: n })
    } finally {
      firstDone()
    }
  }, {
    attempts: Infinity,
    baseDelayMs: RETRY_BASE_DELAY_MS,
    maxDelayMs: RETRY_MAX_DELAY_MS,
    sleep: options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())),
    ...(options.random ? { random: options.random } : {}),
    onRetry: (_error, n, delayMs) => logger.server.info('Retrying startup reconciliation', { attempt: n + 1, delayMs }),
  })
  void reconciled.catch(() => undefined)
  await first
}
