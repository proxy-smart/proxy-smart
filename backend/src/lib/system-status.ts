// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { getFHIRServerInfo } from './fhir-utils';
import { getAllServers } from './fhir-server-store';
import { config } from '../config';
import { keycloakConnectionLogger } from './keycloak-connection-logger';
import { adminApiHealth, adminApiReason, type AdminApiHealth } from './keycloak-admin-health';
import type { FhirServerInfoType, SystemStatusResponseType } from '../schemas/common';
import { getAdminClient } from './kc-admin-factory';
import { currentTenant } from './tenant-context';
import { TenantTtlCache } from './cache/tenant-ttl-cache';
import { keycloakFetch } from './keycloak-fetch';
import { openUpstreamCircuits } from './upstream-fetch';
import { getRuntimeDicomServers } from './dicom-server-config';

export type SystemStatus = SystemStatusResponseType;
export type OverallStatus = SystemStatus['overall'];
export type AdminApiStatus = NonNullable<SystemStatus['keycloak']['adminApi']>;

const STATUS_TTL_MS = 30_000;
const statusCache = new TenantTtlCache<SystemStatus>({ ttlMs: STATUS_TTL_MS });

/**
 * /health always answers 200 (Caddy and the ALB route on the status code alone); the body carries this.
 * unhealthy: sign-in cannot work, i.e. Keycloak is unusable for the backend. degraded: anything less.
 */
export function deriveOverall(fhirStatus: string, keycloakStatus: string, openCircuits = 0): OverallStatus {
  if (keycloakStatus === 'unhealthy') return 'unhealthy';
  if (openCircuits > 0) return 'degraded';
  const statuses = [fhirStatus, keycloakStatus].filter(s => s !== 'not_configured');
  return statuses.every(s => s === 'healthy') ? 'healthy' : 'degraded';
}

type OpenCircuit = NonNullable<SystemStatus['openCircuits']>[number];

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** The open circuits among these upstream URLs, so a tenant sees only its own servers. */
export function circuitsAmong(urls: readonly string[], open: readonly OpenCircuit[] = openUpstreamCircuits()): OpenCircuit[] {
  const origins = new Set(urls.map(originOf));
  return open.filter((circuit) => origins.has(circuit.origin));
}

async function collectFhirStatus(): Promise<SystemStatus['fhir']> {
  const servers: FhirServerInfoType[] = [];
  for (const { identifier: name, url: base } of await getAllServers()) {
    const [refused] = circuitsAmong([base]);
    if (refused) {
      servers.push({
        name,
        url: base,
        status: 'unhealthy',
        accessible: false,
        version: 'unknown',
        error: `Not answering; requests are refused for ${refused.retryAfterSeconds} s before the next probe`,
      });
      continue;
    }
    try {
      const info = await getFHIRServerInfo(base);
      servers.push({
        name,
        url: base,
        status: info.supported ? 'healthy' : 'degraded',
        accessible: info.supported,
        version: info.fhirVersion,
        serverName: info.serverName,
        serverVersion: info.serverVersion
      });
    } catch (err) {
      servers.push({
        name,
        url: base,
        status: 'unhealthy',
        accessible: false,
        version: 'unknown',
        error: err instanceof Error ? err.message : 'Unknown error'
      });
    }
  }
  const healthy = servers.filter(s => s.status === 'healthy').length;
  const status = servers.length === 0 ? 'not_configured' : healthy === servers.length ? 'healthy' : healthy > 0 ? 'degraded' : 'unhealthy';
  return { status, totalServers: servers.length, healthyServers: healthy, servers };
}

/** How long a passively recorded Admin API outcome stands in for an active check. */
export const ADMIN_API_OUTCOME_FRESH_MS = 5 * 60_000;

/** The last Admin API outcome of the service account, after one cheap call when none is recent. */
export async function adminApiStatus(
  health: AdminApiHealth = adminApiHealth,
  probe: () => Promise<unknown> = probeAdminApi,
  now: number = Date.now(),
): Promise<AdminApiStatus> {
  const recent = health.outcome();
  if (!recent || now - recent.at > ADMIN_API_OUTCOME_FRESH_MS) {
    await probe().catch(() => undefined);
  }
  const outcome = health.outcome();
  if (!outcome) return { status: 'unknown' };
  return { status: outcome.state, checkedAt: new Date(outcome.at).toISOString(), reason: adminApiReason(outcome) };
}

/** Reads a client, as sign-in does; the admin client records the outcome. */
async function probeAdminApi(): Promise<void> {
  const admin = await getAdminClient();
  await admin?.clients.find({ max: 1 });
}

/** Keycloak status from discovery plus the Admin API: a rejected service account blocks sign-in, an unreachable one degrades. */
export function keycloakStatusFrom(adminApi: AdminApiStatus): { status: string; reason?: string } {
  if (adminApi.status === 'rejected') return { status: 'unhealthy', reason: adminApi.reason };
  if (adminApi.status === 'unreachable') return { status: 'degraded', reason: adminApi.reason };
  return { status: 'healthy' };
}

async function collectKeycloakStatus(): Promise<SystemStatus['keycloak']> {
  const realm = config.keycloak.realm ?? '';
  const base = process.env.KEYCLOAK_BASE_URL;
  if (!base) {
    return { status: 'not_configured', accessible: false, realm };
  }

  const startTime = performance.now();

  try {
    const kcUrl = `${base}/realms/${realm}/.well-known/openid-configuration`;
    const resp = await keycloakFetch(kcUrl, { method: 'GET', signal: AbortSignal.timeout(4000) });
    const responseTime = Math.round(performance.now() - startTime);

    if (resp.ok) {
      await keycloakConnectionLogger.logConnectionAttempt('connected', realm, base, responseTime);
      const lastConnected = await keycloakConnectionLogger.getLastConnectedTime();
      const adminApi = await adminApiStatus();

      return {
        ...keycloakStatusFrom(adminApi),
        accessible: true,
        realm,
        lastConnected: lastConnected || undefined,
        adminApi,
      };
    }

    const reason = `realm discovery answered HTTP ${resp.status}`;
    await keycloakConnectionLogger.logConnectionAttempt('failed', realm, base, responseTime, `HTTP ${resp.status}: ${resp.statusText}`);
    return { status: 'unhealthy', accessible: false, realm, reason };
  } catch (error) {
    const responseTime = Math.round(performance.now() - startTime);
    const message = error instanceof Error ? error.message : 'Unknown error';
    await keycloakConnectionLogger.logConnectionAttempt('failed', realm, base, responseTime, message);
    return { status: 'unhealthy', accessible: false, realm, reason: `Keycloak unreachable: ${message}` };
  }
}

async function probeSystemStatus(): Promise<SystemStatus> {
  const [fhir, keycloak] = await Promise.all([
    collectFhirStatus(),
    collectKeycloakStatus()
  ]);
  const openCircuits = circuitsAmong([...fhir.servers.map((server) => server.url), ...getRuntimeDicomServers().map((server) => server.baseUrl)]);
  const memoryUsage = process.memoryUsage();
  return {
    version: config.version,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    overall: deriveOverall(fhir.status, keycloak.status, openCircuits.length),
    ...(openCircuits.length > 0 && { openCircuits }),
    operatorControls: !currentTenant(),
    fhir,
    keycloak,
    memory: {
      used: Math.round(memoryUsage.heapUsed / 1024 / 1024),
      total: Math.round(memoryUsage.rss / 1024 / 1024)
    }
  };
}

/** The current host's status, probed at most every 30 s unless forced; each tenant has its own. */
export async function collectSystemStatus(force = false): Promise<SystemStatus> {
  if (!force) return statusCache.getOrLoad('status', probeSystemStatus);
  const status = await probeSystemStatus();
  statusCache.set('status', status);
  return status;
}
