// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { getFHIRServerInfo } from './fhir-utils';
import { getAllServers } from './fhir-server-store';
import { config } from '../config';
import { keycloakConnectionLogger } from './keycloak-connection-logger';
import { adminApiHealth, adminApiReason, type AdminApiHealth, type AdminApiState } from './keycloak-admin-health';
import { getAdminClient } from './kc-admin-factory';

interface FhirServerEntry {
  name: string;
  url: string;
  status: string;
  accessible: boolean;
  version: string;
  serverName?: string;
  serverVersion?: string;
  error?: string;
}

export type OverallStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface AdminApiStatus {
  status: AdminApiState | 'unknown';
  checkedAt?: string;
  reason?: string;
}

export interface SystemStatus {
  version: string;
  timestamp: string;
  uptime: number;
  overall: OverallStatus;
  fhir: {
    status: string;
    totalServers: number;
    healthyServers: number;
    servers: FhirServerEntry[];
  };
  keycloak: {
    status: string;
    accessible: boolean;
    realm: string;
    lastConnected?: string;
    reason?: string;
    adminApi?: AdminApiStatus;
  };
  memory: {
    used: number;
    total: number;
  };
}

export let lastSystemStatus: SystemStatus | null = null;
export let lastSystemStatusUpdated = 0;

const STATUS_TTL_MS = 30_000;

/**
 * /health always answers 200 (Caddy and the ALB route on the status code alone); the body carries this.
 * unhealthy: sign-in cannot work, i.e. Keycloak is unusable for the backend. degraded: anything less.
 */
export function deriveOverall(fhirStatus: string, keycloakStatus: string): OverallStatus {
  if (keycloakStatus === 'unhealthy') return 'unhealthy';
  const statuses = [fhirStatus, keycloakStatus].filter(s => s !== 'not_configured');
  return statuses.every(s => s === 'healthy') ? 'healthy' : 'degraded';
}

async function collectFhirStatus(): Promise<SystemStatus['fhir']> {
  const servers: FhirServerEntry[] = [];
  for (const { identifier: name, url: base } of await getAllServers()) {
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
    const resp = await fetch(kcUrl, { method: 'GET', signal: AbortSignal.timeout(4000) });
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

export async function collectSystemStatus(force = false): Promise<SystemStatus> {
  const now = Date.now();
  if (!force && lastSystemStatus && now - lastSystemStatusUpdated < STATUS_TTL_MS) {
    return lastSystemStatus;
  }
  const [fhir, keycloak] = await Promise.all([
    collectFhirStatus(),
    collectKeycloakStatus()
  ]);
  const overall = deriveOverall(fhir.status, keycloak.status);
  const memoryUsage = process.memoryUsage();
  lastSystemStatus = {
    version: config.version,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    overall,
    fhir,
    keycloak,
    memory: {
      used: Math.round(memoryUsage.heapUsed / 1024 / 1024),
      total: Math.round(memoryUsage.rss / 1024 / 1024)
    }
  };
  lastSystemStatusUpdated = now;
  return lastSystemStatus;
}
