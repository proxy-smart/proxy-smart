// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Consent } from 'fhir/r4'
import { bundleResources, nextPageUrl } from '../fhir-bundle'
import { getDefaultFhirServer, getServerInfoByName } from '../fhir-server-store'
import { serviceAccountFhirHeaders, SHL_WRITE_SCOPE } from '../service-account'
import { upstreamFetch, type UpstreamFetch } from '../upstream-fetch'
import { isRecord } from '../type-guards'
import type { ConsentKind } from '@/schemas/consent'
import { pcfMapperSettings, planPcfMapping, type ConsentMapping, type ConsentValidator, type MappingOutcome, type PcfMapperSettings } from './pcf-mapper'
import { isFhirConsent, type FhirConsent } from './types'

export interface ConsentMigrationRun {
  serverUrl: string
  settings: PcfMapperSettings
  apply: boolean
  fetch: UpstreamFetch
  headers: () => Promise<Record<string, string>>
  validate?: ConsentValidator
  pageSize?: number
}

export interface MigrationReport {
  mappings: ConsentMapping[]
  written: string[]
  failed: { reference: string; error: string }[]
}

class WriteConflict extends Error {}

async function storedConsents(run: ConsentMigrationRun): Promise<FhirConsent[]> {
  const consents: FhirConsent[] = []
  let url: string | null = `${run.serverUrl}/Consent?_count=${run.pageSize ?? 100}`
  while (url) {
    const resp = await run.fetch(url, { headers: { ...(await run.headers()), 'Cache-Control': 'no-cache' } })
    if (!resp.ok) throw new Error(`Consent search answered ${resp.status}`)
    const bundle: unknown = await resp.json()
    consents.push(...bundleResources(bundle, isFhirConsent))
    url = nextPageUrl(bundle, run.serverUrl)
  }
  return consents
}

function consentUrl(run: ConsentMigrationRun, id: string | undefined): string {
  return `${run.serverUrl}/Consent/${encodeURIComponent(id ?? '')}`
}

async function readConsent(run: ConsentMigrationRun, id: string | undefined): Promise<FhirConsent> {
  const resp = await run.fetch(consentUrl(run, id), { headers: { ...(await run.headers()), 'Cache-Control': 'no-cache' } })
  const body: unknown = resp.ok ? await resp.json() : null
  if (!isFhirConsent(body)) throw new Error(`re-reading the Consent answered ${resp.status}`)
  return body
}

async function writeMapped(run: ConsentMigrationRun, stored: FhirConsent, mapped: Consent): Promise<void> {
  const version = stored.meta?.versionId
  const resp = await run.fetch(consentUrl(run, mapped.id), {
    method: 'PUT',
    headers: { ...(await run.headers()), ...(version ? { 'If-Match': `W/"${version}"` } : {}) },
    body: JSON.stringify(mapped),
  })
  if (resp.ok) return
  const body: unknown = await resp.json().catch(() => null)
  const issue = isRecord(body) && Array.isArray(body.issue) && isRecord(body.issue[0]) ? body.issue[0].diagnostics : undefined
  const message = `PUT answered ${resp.status}${typeof issue === 'string' ? `: ${issue}` : ''}`
  throw resp.status === 412 ? new WriteConflict(message) : new Error(message)
}

/** A Consent changed since it was read is read again and mapped once more; a second conflict is reported. */
async function writeOrRetry(run: ConsentMigrationRun, stored: FhirConsent, mapping: ConsentMapping, mapped: Consent): Promise<ConsentMapping> {
  try {
    await writeMapped(run, stored, mapped)
    return mapping
  } catch (error) {
    if (!(error instanceof WriteConflict)) throw error
  }
  const fresh = await readConsent(run, stored.id)
  const again = await planPcfMapping(fresh, run.settings, run.validate, run.serverUrl)
  if (again.mapped) await writeMapped(run, fresh, again.mapped)
  return again
}

/** Map every stored Consent and, only with `apply`, write each mapping that decides alike and passes the profile. */
export async function migrateStoredConsents(run: ConsentMigrationRun): Promise<MigrationReport> {
  const report: MigrationReport = { mappings: [], written: [], failed: [] }
  for (const stored of await storedConsents(run)) {
    const mapping = await planPcfMapping(stored, run.settings, run.validate, run.serverUrl)
    if (!run.apply || !mapping.mapped) {
      report.mappings.push(mapping)
      continue
    }
    try {
      const written = await writeOrRetry(run, stored, mapping, mapping.mapped)
      report.mappings.push(written)
      if (written.mapped) report.written.push(written.reference)
    } catch (error) {
      report.mappings.push(mapping)
      report.failed.push({ reference: mapping.reference, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return report
}

export type MigrationTotals = Record<MappingOutcome, number>

export function migrationTotals(report: MigrationReport): MigrationTotals {
  const totals: MigrationTotals = { rewrite: 0, current: 0, refused: 0, unsupported: 0, ignored: 0 }
  for (const mapping of report.mappings) totals[mapping.outcome] += 1
  return totals
}

export interface MigrationServer {
  name: string
  url: string
}

export interface ServerMigration {
  server: MigrationServer
  apply: boolean
  report: MigrationReport
}

export async function migrationServer(name?: string): Promise<MigrationServer | undefined> {
  const server = name ? await getServerInfoByName(name) : await getDefaultFhirServer()
  return server ? { name: server.name, url: server.url } : undefined
}

export function unknownServerMessage(name?: string): string {
  return name ? `No FHIR server is registered as "${name}".` : 'No FHIR server is registered.'
}

/** Map the Consents of a registered FHIR server through the service account. */
export async function migrateServerConsents(server: MigrationServer, options: { kinds?: readonly ConsentKind[]; apply: boolean }): Promise<ServerMigration> {
  const report = await migrateStoredConsents({
    serverUrl: server.url,
    settings: pcfMapperSettings(options.kinds),
    apply: options.apply,
    fetch: upstreamFetch,
    headers: () => serviceAccountFhirHeaders(SHL_WRITE_SCOPE),
  })
  return { server, apply: options.apply, report }
}

export function formatMigrationReport(report: MigrationReport, apply: boolean): string {
  const lines = report.mappings.flatMap((mapping) => [
    `${mapping.reference}  ${mapping.outcome}`,
    ...mapping.changes.map((change) => `  ~ ${change}`),
    ...mapping.problems.map((problem) => `  ! ${problem}`),
  ])
  const count = migrationTotals(report)
  const totals = `${report.mappings.length} Consent(s): ${count.rewrite} to rewrite, ${count.current} already PCF, `
    + `${count.refused} refused, ${count.unsupported} unsupported, ${count.ignored} ignored`
  const outcome = apply
    ? `written ${report.written.length}, failed ${report.failed.length}${report.failed.map((failure) => `\n  ${failure.reference}: ${failure.error}`).join('')}`
    : 'dry run: nothing written; pass --apply to write'
  return [...lines, '', totals, outcome].join('\n')
}
