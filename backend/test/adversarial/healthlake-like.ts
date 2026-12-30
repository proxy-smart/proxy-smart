// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * HAPI behind the answers Amazon HealthLake gives, so the attack suites run against a server that differs from HAPI the
 * way HealthLake does. Each rule was recorded on a live data store on 2026-12-30.
 * `bun healthlake-like.ts <port> <hapi-base>`; `stack.ts` starts it when ADVERSARIAL_UPSTREAM=healthlake.
 */
import { randomUUID } from 'crypto'
import { isRecord } from '@proxy-smart/guards'

const MAX_COUNT = 100
/** Types whose `patient` parameter HealthLake answers but names only among their _include values. */
const PATIENT_UNDECLARED: ReadonlySet<unknown> = new Set([
  'CarePlan', 'CareTeam', 'ClinicalImpression', 'Composition', 'Condition', 'DeviceRequest', 'DeviceUseStatement', 'DiagnosticReport',
  'DocumentManifest', 'DocumentReference', 'Encounter', 'EpisodeOfCare', 'Flag', 'Goal', 'ImagingStudy', 'List', 'MedicationAdministration',
  'MedicationRequest', 'MedicationStatement', 'Observation', 'Procedure', 'RiskAssessment', 'ServiceRequest',
])
const INTERACTIONS: ReadonlySet<unknown> = new Set(['read', 'update', 'delete', 'create', 'search-type'])
const OPERATIONS: Readonly<Record<string, readonly string[]>> = { Patient: ['everything'], Group: ['export'] }
const HOP_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'connection']

const [port, hapi] = process.argv.slice(2)
if (!port || !hapi) throw new Error('usage: bun healthlake-like.ts <port> <hapi-base>')
const base = `http://localhost:${port}/r4`

/** HAPI's paging URLs behind the opaque tokens handed out for them. */
const pages = new Map<string, string>()

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const outcome = (code: string, diagnostics: string) => ({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code, diagnostics }] })
const refuse = (status: number, code: string, diagnostics: string): Response => Response.json(outcome(code, diagnostics), { status, headers: { 'content-type': 'application/fhir+json' } })

function capabilitiesOf(statement: Record<string, unknown>): Record<string, unknown> {
  const { patchFormat: _patchFormat, ...declared } = statement
  const rest = list(statement.rest).filter(isRecord).map((server) => ({
    ...server,
    interaction: ['search-system', 'batch', 'transaction'].map((code) => ({ code })),
    operation: [],
    searchParam: [],
    resource: list(server.resource).filter(isRecord).map(resourceOf),
  }))
  return { ...declared, format: ['application/fhir+json'], rest }
}

function resourceOf(resource: Record<string, unknown>): Record<string, unknown> {
  const { readHistory: _readHistory, conditionalCreate: _conditionalCreate, conditionalRead: _conditionalRead, updateCreate: _updateCreate, ...declared } = resource
  const type = String(resource.type)
  const params = list(resource.searchParam).filter(isRecord)
  const undeclared = PATIENT_UNDECLARED.has(type) && params.some((param) => param.name === 'patient')
  const includes = list(resource.searchInclude).filter((include) => include !== '*' && include !== `${type}:patient`)
  return {
    ...declared,
    interaction: list(resource.interaction).filter((interaction) => isRecord(interaction) && INTERACTIONS.has(interaction.code)),
    operation: list(resource.operation).filter((operation) => isRecord(operation) && OPERATIONS[type]?.includes(String(operation.name))),
    searchParam: params.filter((param) => !(undeclared && param.name === 'patient')),
    searchInclude: undeclared || params.some((param) => param.name === 'patient') ? [...includes, `${type}:patient`] : includes,
    searchRevInclude: list(resource.searchRevInclude).filter((include) => include !== '*'),
  }
}

/** A searchset without the total nobody asked for, its next page behind a `page` token on the search's own URL. */
function searchsetOf(bundle: Record<string, unknown>, path: string, search: URLSearchParams): Record<string, unknown> {
  const { total, link, ...rest } = bundle
  const next = list(link).filter(isRecord).find((entry) => entry.relation === 'next')
  const links: Record<string, unknown>[] = []
  if (typeof next?.url === 'string') {
    const token = `AAMA-${randomUUID()}`
    pages.set(token, next.url)
    const continued = new URLSearchParams(search)
    continued.set('page', token)
    links.push({ relation: 'next', url: `${base}${path}?${continued}` })
  }
  const counted = search.get('_summary') === 'count' || search.get('_total') === 'accurate'
  return { ...rest, ...(counted ? { total } : {}), ...(links.length > 0 ? { link: links } : {}) }
}

function refusal(request: Request, path: string, search: URLSearchParams): Response | null {
  const [type = '', id, third] = path.split('/').filter(Boolean)
  const count = search.get('_count')
  if (path.startsWith('//') && !request.headers.has('authorization')) return refuse(401, 'security', 'Unauthorized')
  if (Number(count) > MAX_COUNT) {
    return refuse(400, 'processing', `1 validation error detected: Value '${count}' at '_count' failed to satisfy constraint: Member must have value less than or equal to ${MAX_COUNT}`)
  }
  if (count === '0') return refuse(501, 'not-supported', 'Interaction not supported.')
  if (id && third && /^[A-Z]/.test(third)) return refuse(400, 'invalid', 'Interaction not supported.')
  const operation = [type, id, third].find((segment) => segment?.startsWith('$'))
  if (operation && !Object.values(OPERATIONS).flat().includes(operation.slice(1))) return refuse(400, 'invalid', 'Interaction not supported.')
  return null
}

function upstreamUrl(path: string, search: URLSearchParams): string | null {
  const token = search.get('page')
  if (token) return pages.get(token) ?? null
  const forwarded = new URLSearchParams([...search].filter(([name, value]) => !(/^_(rev)?include/.test(name) && value === '*')))
  const query = forwarded.toString()
  return `${hapi}${path.replace(/^\/+/, '/')}${query ? `?${query}` : ''}`
}

async function answer(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/r4')) return new Response('not found', { status: 404 })
  const path = url.pathname.slice('/r4'.length)
  const refused = refusal(request, path, url.searchParams)
  if (refused) return refused
  const target = upstreamUrl(path, url.searchParams)
  if (!target) return refuse(400, 'processing', 'The page token is not valid.')

  const headers = new Headers(request.headers)
  headers.delete('host')
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : (await request.text()).replaceAll(base, hapi)
  const response = await fetch(target, { method: request.method, headers, body, redirect: 'manual' })
  const answered = new Headers(response.headers)
  for (const name of HOP_HEADERS) answered.delete(name)
  for (const name of ['location', 'content-location']) {
    const value = answered.get(name)
    if (value) answered.set(name, value.replaceAll(hapi, base))
  }
  if (!response.headers.get('content-type')?.includes('json')) return new Response(response.body, { status: response.status, headers: answered })

  const text = await response.text()
  const parsed: unknown = text ? JSON.parse(text) : null
  const shaped = !isRecord(parsed) ? parsed
    : parsed.resourceType === 'CapabilityStatement' ? capabilitiesOf(parsed)
      : parsed.resourceType === 'Bundle' && parsed.type === 'searchset' ? searchsetOf(parsed, path, url.searchParams)
        : parsed
  return new Response(shaped === null ? null : JSON.stringify(shaped).replaceAll(hapi, base), { status: response.status, headers: answered })
}

Bun.serve({ port: Number(port), hostname: '127.0.0.1', idleTimeout: 120, fetch: answer })
console.info(`HealthLake-like FHIR server on ${base}, in front of ${hapi}`)
