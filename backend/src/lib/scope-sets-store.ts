// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// Scope sets live in the admin config store, so every backend task sees the same sets and they survive a redeploy.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { t } from 'elysia'
import { Value } from '@sinclair/typebox/value'
import { ScopeSet, type ScopeSetType } from '@/schemas'
import { adminConfigStore, type AdminConfigValue } from './admin-config-store'
import { logger } from './logger'
import { DATA_DIR } from './paths'
import { currentTenant } from './tenant-context'

interface ScopeSetCollection {
  sets: ScopeSetType[]
}

/** Also the filename stem in file mode; `scope-sets.json` was the task-local file this store replaced. */
const CONFIG_KEY = 'scope-set-collection'
const LEGACY_PATH = join(DATA_DIR, 'scope-sets.json')
const ScopeSetList = t.Array(ScopeSet)
const EMPTY: ScopeSetCollection = { sets: [] }

let legacy: ScopeSetType[] | null = null

function legacySets(): ScopeSetType[] {
  if (legacy) return legacy
  legacy = []
  if (!existsSync(LEGACY_PATH)) return legacy
  try {
    const parsed: unknown = JSON.parse(readFileSync(LEGACY_PATH, 'utf-8'))
    if (Value.Check(ScopeSetList, parsed)) legacy = parsed
  } catch (error) {
    logger.server.warn('Could not read the legacy scope-sets.json; starting without it', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return legacy
}

/** Until the first write, the sets of the legacy file carry over to the deployment's realm, never to a tenant. */
function merge(_defaults: ScopeSetCollection, raw: AdminConfigValue | null): ScopeSetCollection {
  if (!raw || !('sets' in raw)) return { sets: currentTenant() ? [] : [...legacySets()] }
  const { sets } = raw
  return { sets: Value.Check(ScopeSetList, sets) ? sets : [] }
}

/** Served from the store's short-lived cache; for labels that must not wait on the database. */
export function loadScopeSets(): ScopeSetType[] {
  return adminConfigStore.get(CONFIG_KEY, EMPTY, merge).sets
}

export function getScopeSet(id: string): ScopeSetType | undefined {
  return loadScopeSets().find((set) => set.id === id)
}

/** Read through to the backend, for the admin API. */
export async function readScopeSets(): Promise<ScopeSetType[]> {
  return (await adminConfigStore.reload(CONFIG_KEY, EMPTY, merge)).sets
}

const mutateSets = (update: (sets: ScopeSetType[]) => ScopeSetType[]) =>
  adminConfigStore.mutate(CONFIG_KEY, EMPTY, merge, ({ sets }) => ({ sets: update(sets) }))

export async function createScopeSet(data: { name: string; description?: string; scopes: string[] }): Promise<ScopeSetType> {
  const now = new Date().toISOString()
  const created: ScopeSetType = {
    id: `scope-${crypto.randomUUID()}`,
    name: data.name,
    description: data.description,
    scopes: data.scopes,
    isTemplate: false,
    createdAt: now,
    updatedAt: now,
  }
  await mutateSets((sets) => [...sets, created])
  return created
}

/** Null when there is no such set or it is a built-in template. */
export async function updateScopeSet(id: string, data: { name?: string; description?: string; scopes?: string[] }): Promise<ScopeSetType | null> {
  const editable = (set: ScopeSetType) => set.id === id && !set.isTemplate
  const { sets } = await mutateSets((current) => current.map((set) => editable(set)
    ? {
        ...set,
        ...(data.name !== undefined && { name: data.name }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.scopes !== undefined && { scopes: data.scopes }),
        updatedAt: new Date().toISOString(),
      }
    : set))
  return sets.find(editable) ?? null
}

/** False when there is no such set or it is a built-in template. */
export async function deleteScopeSet(id: string): Promise<boolean> {
  const before = await readScopeSets()
  if (!before.some((set) => set.id === id && !set.isTemplate)) return false
  await mutateSets((sets) => sets.filter((set) => set.id !== id || set.isTemplate))
  return true
}
