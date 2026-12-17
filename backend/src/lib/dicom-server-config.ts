// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Upstream credentials live in the admin config store, never in realm attributes,
// which every view-realm holder and realm export can read.

import { Value } from '@sinclair/typebox/value'
import { config } from '@/config'
import { DicomServerConfig, type DicomServerConfigType } from '@/schemas'
import { adminConfigStore, type AdminConfigStore, type AdminConfigValue } from './admin-config-store'
import { trimTrailingSlashes } from '@proxy-smart/guards'

const CONFIG_KEY = 'dicom-servers'

interface StoredDicomServers {
  servers: DicomServerConfigType[]
}

const DEFAULTS: StoredDicomServers = { servers: [] }

function toDicomServers(raw: unknown): DicomServerConfigType[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((server): server is DicomServerConfigType => Value.Check(DicomServerConfig, server))
}

function merge(_defaults: StoredDicomServers, raw: AdminConfigValue | null): StoredDicomServers {
  return { servers: toDicomServers(raw?.servers) }
}

/** A single server synthesized from DICOMWEB_* when none is configured. */
function envFallbackServers(): DicomServerConfigType[] {
  if (!config.dicomweb.enabled || !config.dicomweb.baseUrl) return []
  return [{
    id: ENV_FALLBACK_ID,
    name: 'Default PACS',
    baseUrl: config.dicomweb.baseUrl,
    wadoRoot: config.dicomweb.wadoRoot || undefined,
    qidoRoot: config.dicomweb.qidoRoot || undefined,
    authType: config.dicomweb.upstreamAuth ? 'header' : 'none',
    authHeader: config.dicomweb.upstreamAuth || undefined,
    timeoutMs: config.dicomweb.timeoutMs,
    isDefault: true,
  }]
}

const ENV_FALLBACK_ID = 'env-default'

const sameBase = (a: DicomServerConfigType, b: DicomServerConfigType): boolean =>
  trimTrailingSlashes(a.baseUrl) === trimTrailingSlashes(b.baseUrl)

// Once a configured server reaches the same PACS, the persisted env fallback is a duplicate.
function withoutShadowedFallback(servers: DicomServerConfigType[]): DicomServerConfigType[] {
  const fallback = servers.find(s => s.id === ENV_FALLBACK_ID)
  if (!fallback || !servers.some(s => s.id !== ENV_FALLBACK_ID && sameBase(s, fallback))) return servers
  return servers.filter(s => s.id !== ENV_FALLBACK_ID)
}

/** Configured servers, else the env fallback. */
export function getRuntimeDicomServers(store: AdminConfigStore = adminConfigStore): DicomServerConfigType[] {
  const { servers } = store.get(CONFIG_KEY, DEFAULTS, merge)
  return servers.length > 0 ? withoutShadowedFallback(servers) : envFallbackServers()
}

/** The server flagged default, else the first one: where unscoped /dicomweb requests go */
export function pickDefaultDicomServer(servers: readonly DicomServerConfigType[]): DicomServerConfigType | null {
  return servers.find(s => s.isDefault) ?? servers[0] ?? null
}

export function getDefaultDicomServer(store: AdminConfigStore = adminConfigStore): DicomServerConfigType | null {
  return pickDefaultDicomServer(getRuntimeDicomServers(store))
}

export function getDicomServerById(id: string, store: AdminConfigStore = adminConfigStore): DicomServerConfigType | null {
  return getRuntimeDicomServers(store).find(s => s.id === id) ?? null
}

/** Read-modify-write of the server list, safe against a concurrent write from another task. */
export async function updateDicomServers(
  update: (servers: DicomServerConfigType[]) => DicomServerConfigType[],
  store: AdminConfigStore = adminConfigStore,
): Promise<DicomServerConfigType[]> {
  const next = await store.mutate(CONFIG_KEY, DEFAULTS, merge, current => ({
    servers: withoutShadowedFallback(update(current.servers.length > 0 ? current.servers : envFallbackServers())),
  }))
  return next.servers
}

/** Load the persisted list before serving, so no request sees the empty default. */
export async function loadDicomServers(store: AdminConfigStore = adminConfigStore): Promise<void> {
  await store.reload(CONFIG_KEY, DEFAULTS, merge)
}
