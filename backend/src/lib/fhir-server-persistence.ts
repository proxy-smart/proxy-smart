// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Admin-added FHIR servers live in the admin config store, so every backend task sees them and they survive a redeploy.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { adminConfigStore, type AdminConfigValue } from './admin-config-store'
import { logger } from './logger'
import { DATA_DIR } from './paths'
import { isRecord } from './type-guards'
import { currentTenant } from './tenant-context'

export const PersistedServer = Type.Object({
  url: Type.String(),
  name: Type.Optional(Type.String()),
  strictCapabilities: Type.Optional(Type.Boolean()),
  listedInBrandBundle: Type.Optional(Type.Boolean()),
  organizationIds: Type.Optional(Type.Array(Type.String())),
})
export type PersistedServer = Static<typeof PersistedServer>

export type PersistedServers = Map<string, PersistedServer>

interface StoredServers {
  servers: Record<string, PersistedServer>
}

/** Also the filename stem in file mode, so a file-backed deployment keeps reading the file it always had. */
const CONFIG_KEY = 'fhir-servers'
const LEGACY_PATH = join(DATA_DIR, `${CONFIG_KEY}.json`)
const EMPTY: StoredServers = { servers: {} }

function toServers(raw: unknown): Record<string, PersistedServer> {
  if (!isRecord(raw)) return {}
  const servers: Record<string, PersistedServer> = {}
  for (const [id, server] of Object.entries(raw)) {
    const known = Value.Clean(PersistedServer, structuredClone(server))
    if (Value.Check(PersistedServer, known)) servers[id] = known
    else logger.fhir.warn('Skipping a malformed saved FHIR server', { id })
  }
  return servers
}

let legacy: Record<string, PersistedServer> | null = null

function legacyServers(): Record<string, PersistedServer> {
  if (legacy) return legacy
  legacy = {}
  if (!existsSync(LEGACY_PATH)) return legacy
  try {
    const parsed: unknown = JSON.parse(readFileSync(LEGACY_PATH, 'utf-8'))
    legacy = isRecord(parsed) ? toServers(parsed.servers) : {}
  } catch (error) {
    logger.fhir.warn('Could not read the legacy fhir-servers.json; starting without it', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return legacy
}

/** Until the first write, the servers of a task-local fhir-servers.json carry over to the deployment's realm, never to a tenant. */
function merge(_defaults: StoredServers, raw: AdminConfigValue | null): StoredServers {
  if (!raw || !('servers' in raw)) return { servers: currentTenant() ? {} : { ...legacyServers() } }
  return { servers: toServers(raw.servers) }
}

const toMap = ({ servers }: StoredServers): PersistedServers => new Map(Object.entries(servers))

/** Read through to the backend. */
export async function readPersistedServers(): Promise<PersistedServers> {
  return toMap(await adminConfigStore.reload(CONFIG_KEY, EMPTY, merge))
}

/** Compare-and-set one change, so concurrent writes from other tasks are kept. */
export async function mutatePersistedServers(update: (servers: PersistedServers) => void): Promise<PersistedServers> {
  const next = await adminConfigStore.mutate(CONFIG_KEY, EMPTY, merge, (current) => {
    const servers = toMap(current)
    update(servers)
    return { servers: Object.fromEntries(servers) }
  })
  return toMap(next)
}
