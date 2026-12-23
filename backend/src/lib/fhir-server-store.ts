// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Value } from '@sinclair/typebox/value'
import { config } from '../config'
import { getFHIRServerInfo, getServerIdentifier, clearMetadataCache, isUnknownFhirServer, UNKNOWN_FHIR_VERSION, UNKNOWN_SERVER_NAME, type FHIRVersionInfo } from './fhir-utils'
import { logger } from './logger'
import { trimTrailingSlashes } from '@proxy-smart/guards'
import { mutatePersistedServers, readPersistedServers, type PersistedServer, type PersistedServers } from './fhir-server-persistence'
import { SHARED_SYNC_INTERVAL_MS } from './cache/pg-expiring-table'
import { TenantMap } from './cache/tenant-map'

export interface FHIRServerInfo {
  name: string
  /** The name an admin gave the server; `name` falls back to the software name without one. */
  customName?: string
  url: string
  identifier: string
  metadata: FHIRVersionInfo
  lastUpdated: number
  strictCapabilities?: boolean
  /** False keeps the server out of the public brand bundle; listed unless an admin unlisted it. */
  listedInBrandBundle?: boolean
  organizationIds?: string[]
  /** The extension's upstream authentication every request to this server goes through, instead of the caller's token. */
  upstreamAuth?: string
}



const UNREACHABLE: FHIRVersionInfo = { fhirVersion: UNKNOWN_FHIR_VERSION, serverName: UNKNOWN_SERVER_NAME, supported: false }

const sameUrl = (a: string, b: string): boolean => trimTrailingSlashes(a) === trimTrailingSlashes(b)

const isEnvServerUrl = (url: string): boolean => config.fhir.serverBases.some(base => sameUrl(base, url))

export const DEFAULT_PUBLIC_SERVER_NAME = 'FHIR Server'

/** What clients are told the server is called; the upstream software stays an admin-only detail. */
export function publicServerName(server: Pick<FHIRServerInfo, 'customName'>): string {
  return server.customName ?? DEFAULT_PUBLIC_SERVER_NAME
}

/** A name equal to the software's is not a choice, so it is never published. */
function named(customName: string | undefined, metadata: FHIRVersionInfo, fallback: string): Pick<FHIRServerInfo, 'name' | 'customName'> {
  const chosen = customName && customName !== metadata.serverName ? customName : undefined
  const software = metadata.serverName && metadata.serverName !== UNKNOWN_SERVER_NAME ? metadata.serverName : undefined
  return { customName: chosen, name: chosen ?? software ?? fallback }
}

/** The key a server's settings were saved under, so its proxy URLs survive an upstream that is down at startup. */
function persistedIdentifierFor(url: string): string | undefined {
  for (const [identifier, persisted] of registry().saved) {
    if (sameUrl(persisted.url, url)) return identifier
  }
  return undefined
}

function uniqueIdentifier(base: string, taken: (candidate: string) => boolean = (candidate) => !!registry().store.getServerByName(candidate)): string {
  let candidate = base
  for (let n = 1; taken(candidate); n++) candidate = `${base}-${n}`
  return candidate
}

function persistedEntry(server: FHIRServerInfo): PersistedServer {
  return { ...(registry().saved.get(server.identifier) ?? { url: server.url }), name: server.customName }
}

async function metadataOrUnreachable(url: string): Promise<FHIRVersionInfo> {
  try {
    return await getFHIRServerInfo(url)
  } catch (error) {
    logger.fhir.warn(`Failed to fetch metadata for ${url}`, { error })
    return UNREACHABLE
  }
}

function findByUrl(registry: Map<string, FHIRServerInfo>, url: string): FHIRServerInfo | undefined {
  for (const server of registry.values()) if (sameUrl(server.url, url)) return server
  return undefined
}

/** A saved server as the registry holds it; metadata is fetched again only when the URL changed. */
async function fromPersisted(identifier: string, saved: PersistedServer, current?: FHIRServerInfo): Promise<FHIRServerInfo> {
  const kept = current && sameUrl(current.url, saved.url) ? current : undefined
  const metadata = kept ? kept.metadata : await metadataOrUnreachable(saved.url)
  const fallback = current && !current.customName ? current.name : `Server ${identifier}`
  return {
    ...named(saved.name, metadata, fallback),
    url: kept?.url ?? saved.url,
    identifier,
    metadata,
    lastUpdated: kept?.lastUpdated ?? Date.now(),
    strictCapabilities: saved.strictCapabilities,
    listedInBrandBundle: saved.listedInBrandBundle,
    organizationIds: saved.organizationIds,
    upstreamAuth: saved.upstreamAuth,
  }
}

/** Applies what changed between two saved sets: an env server keeps its place without the settings, an added one goes. */
async function applyPersisted(
  registry: Map<string, FHIRServerInfo>,
  persisted: PersistedServers,
  previous: PersistedServers,
): Promise<Map<string, FHIRServerInfo>> {
  const next = new Map(registry)
  for (const [identifier, saved] of previous) {
    if (persisted.has(identifier)) continue
    const current = next.get(identifier) ?? findByUrl(next, saved.url)
    if (!current) continue
    if (isEnvServerUrl(current.url)) next.set(current.identifier, await fromPersisted(current.identifier, { url: current.url }, current))
    else next.delete(current.identifier)
  }
  for (const [identifier, saved] of persisted) {
    const current = next.get(identifier) ?? findByUrl(next, saved.url)
    const before = previous.get(identifier)
    if (current && before && Value.Equal(before, saved)) continue
    const server = await fromPersisted(current?.identifier ?? identifier, saved, current)
    next.set(server.identifier, server)
    if (!current) logger.fhir.info(`Loaded saved FHIR server: ${server.name}`, { url: saved.url, identifier, fhirVersion: server.metadata.fhirVersion })
  }
  return next
}

class FHIRServerStore {
  private servers = new Map<string, FHIRServerInfo>()
  private isInitialized = false
  private initializing: Promise<void> | null = null
  private error: string | null = null
  private readonly CACHE_TTL = 5 * 60 * 1000

  /** Concurrent callers share one initialization. */
  initializeServers(): Promise<void> {
    if (this.isInitialized) return Promise.resolve()
    this.initializing ??= this.load().finally(() => { this.initializing = null })
    return this.initializing
  }

  private async load(): Promise<void> {
    this.error = null
    try {
      registry().saved = await readPersistedServers().catch((error: unknown) => {
        logger.fhir.warn('Could not read the saved FHIR servers; starting with the configured ones', {
          error: error instanceof Error ? error.message : String(error),
        })
        return new Map()
      })
      const serverInfos = new Map<string, FHIRServerInfo>()

      for (let i = 0; i < config.fhir.serverBases.length; i++) {
        const serverUrl = config.fhir.serverBases[i]
        try {
          const metadata = await getFHIRServerInfo(serverUrl)
          const identifier = persistedIdentifierFor(serverUrl) ?? uniqueIdentifier(getServerIdentifier(metadata, serverUrl, i), (candidate) => serverInfos.has(candidate))
          const serverInfo: FHIRServerInfo = {
            ...named(undefined, metadata, `Server ${i + 1}`),
            url: serverUrl,
            identifier,
            metadata,
            lastUpdated: Date.now()
          }
          serverInfos.set(identifier, serverInfo)
          logger.fhir.info(`Initialized FHIR server: ${serverInfo.name}`, { url: serverUrl, fhirVersion: metadata.fhirVersion })
        } catch (error) {
          logger.fhir.warn(`Failed to fetch metadata for ${serverUrl}`, { error })
          const identifier = persistedIdentifierFor(serverUrl) ?? `server-${i}`
          serverInfos.set(identifier, { name: `Server ${i + 1}`, url: serverUrl, identifier, metadata: UNREACHABLE, lastUpdated: Date.now() })
        }
      }

      this.servers = await applyPersisted(serverInfos, registry().saved, new Map())
      this.isInitialized = true
    } catch (error) {
      logger.fhir.error('Failed to initialize FHIR servers', { error })
      this.error = error instanceof Error ? error.message : 'Unknown error'
    }
  }

  getServerByName(serverName: string): FHIRServerInfo | null {
    return this.servers.get(serverName) || null
  }

  getServerUrlByName(serverName: string): string | null {
    const server = this.servers.get(serverName)
    return server ? server.url : null
  }

  async refreshServer(serverName: string): Promise<void> {
    const server = this.servers.get(serverName)
    if (!server) {
      logger.fhir.warn(`Server ${serverName} not found`)
      return
    }

    try {
      const metadata = await getFHIRServerInfo(server.url)
      this.servers.set(serverName, { ...server, metadata, lastUpdated: Date.now() })
    } catch (error) {
      logger.fhir.error(`Failed to refresh server ${serverName}`, { error })
    }
  }

  async refreshAllServers(): Promise<void> {
    for (const [serverName, server] of this.servers) {
      if (Date.now() - server.lastUpdated > this.CACHE_TTL) {
        await this.refreshServer(serverName)
      }
    }
  }

  getAllServers(): FHIRServerInfo[] {
    return Array.from(this.servers.values())
  }

  snapshot(): Map<string, FHIRServerInfo> {
    return new Map(this.servers)
  }

  replaceAll(servers: Map<string, FHIRServerInfo>): void {
    this.servers = servers
  }

  addServer(identifier: string, serverInfo: FHIRServerInfo): void {
    this.servers.set(identifier, serverInfo)
  }

  updateServer(identifier: string, serverInfo: FHIRServerInfo): void {
    this.servers.set(identifier, serverInfo)
  }

  /** Puts `serverInfo` where `from` was, under its own identifier, keeping registry order. */
  rekeyServer(from: string, serverInfo: FHIRServerInfo): void {
    this.servers = new Map([...this.servers].map(([id, server]) => (id === from ? [serverInfo.identifier, serverInfo] : [id, server])))
  }

  removeServer(identifier: string): boolean {
    return this.servers.delete(identifier)
  }

  clearError(): void {
    this.error = null
  }

  getError(): string | null {
    return this.error
  }

  getIsInitialized(): boolean {
    return this.isInitialized
  }

  getIsLoading(): boolean {
    return this.initializing !== null
  }
}

/** One tenant's registry; each tenant sees and changes only its own servers. */
interface TenantRegistry {
  store: FHIRServerStore
  /** The saved servers this task's registry reflects. */
  saved: PersistedServers
  queue: Promise<unknown>
  lastSync: number
  pendingSync: Promise<void> | null
  unknownRetry: Promise<void> | null
  lastUnknownRetry: number
}

const registries = new TenantMap<TenantRegistry>()

function registry(): TenantRegistry {
  const existing = registries.get('fhir-servers')
  if (existing) return existing
  const created: TenantRegistry = {
    store: new FHIRServerStore(),
    saved: new Map(),
    queue: Promise.resolve(),
    lastSync: 0,
    pendingSync: null,
    unknownRetry: null,
    lastUnknownRetry: 0,
  }
  registries.set('fhir-servers', created)
  return created
}

/** The current tenant's server registry. */
export function currentFhirServerStore(): FHIRServerStore {
  return registry().store
}

/** Saved-server writes and syncs run one at a time, so a sync never undoes a write it did not see. */
function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const current = registry()
  const result = current.queue.then(run, run)
  current.queue = result.catch(() => undefined)
  return result
}

async function syncNow(): Promise<void> {
  const current = registry()
  current.lastSync = Date.now()
  const persisted = await readPersistedServers()
  if (persisted.size === current.saved.size && [...persisted].every(([id, saved]) => {
    const known = current.saved.get(id)
    return known !== undefined && Value.Equal(known, saved)
  })) return
  const previous = current.saved
  current.saved = persisted
  current.store.replaceAll(await applyPersisted(current.store.snapshot(), persisted, previous))
}

/** Picks up servers another task added, changed or removed; at most once per interval. */
function syncWithStore(): Promise<void> {
  const current = registry()
  if (current.pendingSync) return current.pendingSync
  if (Date.now() - current.lastSync < SHARED_SYNC_INTERVAL_MS) return Promise.resolve()
  current.lastSync = Date.now()
  current.pendingSync = exclusive(syncNow)
    .catch((error: unknown) => {
      logger.fhir.warn('Could not read the saved FHIR servers; keeping the ones this task knows', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
    .finally(() => { current.pendingSync = null })
  return current.pendingSync
}

/** Runs an admin change against the latest saved servers. */
function savedServerChange<T>(change: () => Promise<T>): Promise<T> {
  return exclusive(async () => {
    await ensureServersInitialized()
    await syncNow()
    return change()
  })
}

function retryUnknownServersOnMiss(): Promise<void> {
  const current = registry()
  if (current.unknownRetry) return current.unknownRetry
  if (Date.now() - current.lastUnknownRetry < config.fhir.unknownServerRetryMs) return Promise.resolve()
  current.lastUnknownRetry = Date.now()
  current.unknownRetry = retryUnknownServers().finally(() => { current.unknownRetry = null })
  return current.unknownRetry
}

/** A miss first checks the saved servers and retries any unknown upstream: that server may come back under the name asked for. */
export async function getServerInfoByName(serverName: string): Promise<FHIRServerInfo | null> {
  await ensureServersInitialized()

  const server = registry().store.getServerByName(serverName)
  if (server) {
    void syncWithStore()
    return server
  }
  await syncWithStore()
  if (!registry().store.getAllServers().some(isUnknownFhirServer)) return registry().store.getServerByName(serverName)
  await retryUnknownServersOnMiss()
  return registry().store.getServerByName(serverName)
}

/** The first registered server, the one deployment-wide features default to and whose ImagingStudies decide who reaches the images; null when none is registered. */
export async function getDefaultFhirServer(): Promise<FHIRServerInfo | null> {
  return (await getAllServers())[0] ?? null
}

export async function getDefaultFhirServerUrl(): Promise<string | null> {
  return (await getDefaultFhirServer())?.url ?? null
}

export async function getAllServers(): Promise<FHIRServerInfo[]> {
  await ensureServersInitialized()
  await syncWithStore()
  return registry().store.getAllServers()
}

/** RFC 8707 resource URL a SMART app requests for a server; the single source for token audience and Keycloak provisioning. */
export function fhirResourceUrlFor(server: { identifier: string; metadata: { fhirVersion: string } }): string {
  return `${config.baseUrl}/${config.name}/${server.identifier}/${server.metadata.fhirVersion}`
}

function duplicateUrlRejection(url: string, except?: string): Error | null {
  const existing = registry().store.getAllServers().find(server => sameUrl(server.url, url) && server.identifier !== except)
  return existing ? new Error(`A server with URL ${url} already exists: ${existing.name}`) : null
}

export async function addServer(serverUrl: string, name?: string, organizationIds?: string[]): Promise<FHIRServerInfo> {
  try {
    return await savedServerChange(async () => {
      const normalizedUrl = trimTrailingSlashes(serverUrl)
      const duplicate = duplicateUrlRejection(normalizedUrl)
      if (duplicate) throw duplicate

      const metadata = await getFHIRServerInfo(normalizedUrl)
      const identifier = uniqueIdentifier(getServerIdentifier(metadata, normalizedUrl, Date.now()))
      const serverInfo: FHIRServerInfo = {
        ...named(name, metadata, `Server ${identifier}`),
        url: normalizedUrl,
        identifier,
        metadata,
        lastUpdated: Date.now(),
        organizationIds
      }

      registry().saved = await mutatePersistedServers((servers) => {
        if (servers.has(identifier)) throw new Error(`A server named ${identifier} was just added elsewhere; try again`)
        servers.set(identifier, { url: normalizedUrl, name: serverInfo.customName, organizationIds })
      })
      registry().store.addServer(identifier, serverInfo)

      logger.fhir.info(`Added new FHIR server: ${serverInfo.name}`, { url: normalizedUrl, identifier, version: metadata.fhirVersion })
      return serverInfo
    })
  } catch (error) {
    logger.fhir.error(`Failed to add FHIR server: ${serverUrl}`, { error })
    throw new Error(`Failed to add FHIR server: ${error}`, { cause: error })
  }
}

export async function updateServer(serverIdentifier: string, newServerUrl: string, name?: string, organizationIds?: string[]): Promise<FHIRServerInfo> {
  try {
    return await savedServerChange(async () => {
      const normalizedUrl = trimTrailingSlashes(newServerUrl)
      const duplicate = duplicateUrlRejection(normalizedUrl, serverIdentifier)
      if (duplicate) throw duplicate

      const metadata = await getFHIRServerInfo(normalizedUrl)
      const previous = registry().store.getServerByName(serverIdentifier)
      const serverInfo: FHIRServerInfo = {
        ...named(name, metadata, `Server ${serverIdentifier}`),
        url: normalizedUrl,
        identifier: serverIdentifier,
        metadata,
        lastUpdated: Date.now(),
        organizationIds,
        strictCapabilities: previous?.strictCapabilities,
        listedInBrandBundle: previous?.listedInBrandBundle,
        upstreamAuth: previous?.upstreamAuth,
      }

      registry().saved = await mutatePersistedServers((servers) => {
        servers.set(serverIdentifier, {
          url: normalizedUrl,
          name: serverInfo.customName,
          organizationIds,
          strictCapabilities: serverInfo.strictCapabilities,
          listedInBrandBundle: serverInfo.listedInBrandBundle,
          upstreamAuth: serverInfo.upstreamAuth,
        })
      })
      registry().store.updateServer(serverIdentifier, serverInfo)

      logger.fhir.info(`Updated FHIR server: ${serverInfo.name}`, { url: newServerUrl, identifier: serverIdentifier, version: metadata.fhirVersion })
      return serverInfo
    })
  } catch (error) {
    logger.fhir.error(`Failed to update FHIR server: ${newServerUrl}`, { error })
    throw new Error(`Failed to update FHIR server: ${error}`, { cause: error })
  }
}

/** Re-fetches one server's metadata from its origin. */
export async function refreshServer(serverIdentifier: string): Promise<FHIRServerInfo> {
  await ensureServersInitialized()

  const server = registry().store.getServerByName(serverIdentifier)
  if (!server) {
    throw new Error(`Server '${serverIdentifier}' not found`)
  }

  clearMetadataCache(server.url)
  const metadata = await getFHIRServerInfo(server.url)
  const updated: FHIRServerInfo = {
    ...server,
    ...named(server.customName, metadata, server.name),
    metadata,
    lastUpdated: Date.now()
  }

  registry().store.updateServer(serverIdentifier, updated)
  return updated
}

/** An env server that was unreachable at startup got a placeholder id; once it answers, it takes the id its metadata names. */
function recoveredIdentifier(server: FHIRServerInfo, metadata: FHIRVersionInfo): string {
  if (registry().saved.has(server.identifier)) return server.identifier
  const index = config.fhir.serverBases.findIndex(base => sameUrl(base, server.url))
  if (index < 0) return server.identifier
  const derived = getServerIdentifier(metadata, server.url, index)
  return derived === server.identifier ? derived : uniqueIdentifier(derived)
}

/** Retries the metadata fetch of every server still showing as unknown. */
export async function retryUnknownServers(): Promise<void> {
  await ensureServersInitialized()

  const unknowns = registry().store.getAllServers().filter(isUnknownFhirServer)

  await Promise.allSettled(
    unknowns.map(async (server) => {
      try {
        clearMetadataCache(server.url)
        const metadata = await getFHIRServerInfo(server.url)
        if (metadata.fhirVersion !== UNKNOWN_FHIR_VERSION) {
          const identifier = recoveredIdentifier(server, metadata)
          registry().store.rekeyServer(server.identifier, {
            ...server,
            ...named(server.customName, metadata, server.name),
            identifier,
            metadata,
            lastUpdated: Date.now()
          })
          logger.fhir.info(`Recovered FHIR server metadata: ${metadata.serverName}`, {
            url: server.url,
            identifier,
            previousIdentifier: server.identifier === identifier ? undefined : server.identifier,
          })
        }
      } catch { /* still unreachable, keep as-is */ }
    })
  )
}

function requireServer(serverIdentifier: string): FHIRServerInfo {
  const server = registry().store.getServerByName(serverIdentifier)
  if (!server) throw new Error(`Server '${serverIdentifier}' not found`)
  return server
}

export async function deleteServer(serverIdentifier: string): Promise<void> {
  await savedServerChange(async () => {
    const server = requireServer(serverIdentifier)
    if (registry().saved.has(serverIdentifier)) {
      registry().saved = await mutatePersistedServers((servers) => { servers.delete(serverIdentifier) })
    }
    registry().store.removeServer(serverIdentifier)
    logger.fhir.info(`Deleted FHIR server: ${server.name}`, { url: server.url, identifier: serverIdentifier })
  })
}

/** Saves one setting of a server, env-configured or added. */
export type ServerSettings = Partial<Pick<PersistedServer, 'strictCapabilities' | 'listedInBrandBundle' | 'upstreamAuth'>>

function saveServerSetting(serverIdentifier: string, setting: ServerSettings & Partial<Pick<PersistedServer, 'organizationIds'>>): Promise<FHIRServerInfo> {
  return savedServerChange(async () => {
    const server = requireServer(serverIdentifier)
    const updated: FHIRServerInfo = { ...server, ...setting }
    const persisted = { ...persistedEntry(server), ...setting }
    registry().saved = await mutatePersistedServers((servers) => { servers.set(serverIdentifier, persisted) })
    registry().store.updateServer(serverIdentifier, updated)
    return updated
  })
}

export async function setServerSettings(serverIdentifier: string, settings: ServerSettings): Promise<FHIRServerInfo> {
  const before = registry().store.getServerByName(serverIdentifier)?.upstreamAuth
  const updated = await saveServerSetting(serverIdentifier, settings)
  logger.fhir.info(`Updated settings of server ${updated.name}`, { identifier: serverIdentifier, ...settings })
  if ('upstreamAuth' in settings && settings.upstreamAuth !== before) return refreshServer(serverIdentifier)
  return updated
}

/** The upstream authentication of the registered or saved server `url` belongs to, also while the registry loads. */
export function upstreamAuthForUrl(url: string, servedFrom: (url: string, base: string) => boolean): string | undefined {
  const server = registry().store.getAllServers().find((s) => servedFrom(url, s.url))
  if (server) return server.upstreamAuth
  for (const saved of registry().saved.values()) if (servedFrom(url, saved.url)) return saved.upstreamAuth
  return undefined
}

export async function setServerOrganizations(serverIdentifier: string, organizationIds: string[]): Promise<FHIRServerInfo> {
  const ids = organizationIds.length > 0 ? organizationIds : undefined
  const updated = await saveServerSetting(serverIdentifier, { organizationIds: ids })
  logger.fhir.info(`Set organizationIds for server ${updated.name}`, { identifier: serverIdentifier, organizationIds: ids })
  return updated
}

export async function ensureServersInitialized(): Promise<void> {
  if (!registry().store.getIsInitialized()) {
    await registry().store.initializeServers()
  }
}

