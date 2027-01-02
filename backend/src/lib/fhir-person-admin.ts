// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Value } from '@sinclair/typebox/value'
import { trimTrailingSlashes, isFhirId, referenceTarget } from '@proxy-smart/guards'
import {
  AdminFhirPerson,
  PersonLinkTarget,
  type AdminFhirPersonType,
  type CreateFhirPersonRequestType,
  type FhirPersonLinksRequestType,
  type FhirPersonSearchQueryType,
} from '@/schemas/admin/users'
import { getServerInfoByName } from './fhir-server-store'
import { personChanged } from './consent/person-cache'
import { bundleResources, nextPageUrl } from './fhir-bundle'
import { serviceAccountFhirHeaders, SHL_READ_SCOPE, SHL_WRITE_SCOPE } from './service-account'
import { isRecord } from './type-guards'
import { upstreamFetch } from './upstream-fetch'

const SEARCH_PAGE_SIZE = 50
const SEARCH_PAGES = 10

export class FhirPersonError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502, message: string) {
    super(message)
    this.name = 'FhirPersonError'
  }
}

type UpstreamPerson = Record<string, unknown> & { resourceType: 'Person'; id: string }

function isUpstreamPerson(value: unknown): value is UpstreamPerson {
  return isRecord(value) && value.resourceType === 'Person' && typeof value.id === 'string'
}

/** The fields the console works with; anything malformed upstream is a bad gateway, not a crash. */
function adminView(person: UpstreamPerson): AdminFhirPersonType {
  const { resourceType, id, active, name, telecom, identifier, link } = person
  const view = Value.Clean(AdminFhirPerson, Object.fromEntries(
    Object.entries({ resourceType, id, active, name, telecom, identifier, link }).filter(([, value]) => value !== undefined),
  ))
  if (!Value.Check(AdminFhirPerson, view)) throw new FhirPersonError(502, `Person/${id} from the FHIR server is malformed`)
  return view
}

async function serverBase(serverName: string): Promise<string> {
  const server = await getServerInfoByName(serverName)
  if (!server) throw new FhirPersonError(404, `No FHIR server named ${serverName} is registered`)
  return trimTrailingSlashes(server.url)
}

function personUrl(base: string, personId: string): string {
  if (!isFhirId(personId)) throw new FhirPersonError(400, 'personId is not a FHIR id')
  return `${base}/Person/${personId}`
}

interface UpstreamCall {
  method?: string
  body?: unknown
  headers?: Record<string, string>
}

async function upstream(url: string, scope: string, call: UpstreamCall = {}): Promise<Response> {
  return upstreamFetch(url, {
    method: call.method ?? 'GET',
    headers: { ...(await serviceAccountFhirHeaders(scope)), ...call.headers },
    ...(call.body !== undefined && { body: JSON.stringify(call.body) }),
  })
}

async function personFrom(res: Response, action: string): Promise<UpstreamPerson> {
  if (res.status === 404 || res.status === 410) throw new FhirPersonError(404, `${action}: the Person does not exist`)
  if (res.status === 412) throw new FhirPersonError(409, `${action}: the Person changed since it was read`)
  if (!res.ok) throw new FhirPersonError(502, `${action} failed upstream (HTTP ${res.status})`)
  const body: unknown = await res.json()
  if (!isUpstreamPerson(body)) throw new FhirPersonError(502, `${action}: the FHIR server did not answer with a Person`)
  return body
}

async function readUpstream(base: string, personId: string, scope: string): Promise<UpstreamPerson> {
  return personFrom(await upstream(personUrl(base, personId), scope), 'Reading the Person')
}

async function findPersons(base: string, params: URLSearchParams): Promise<UpstreamPerson[]> {
  params.set('_count', String(SEARCH_PAGE_SIZE))
  const persons: UpstreamPerson[] = []
  let url: string | null = `${base}/Person?${params}`
  for (let page = 0; url && page < SEARCH_PAGES; page++) {
    const res = await upstream(url, SHL_READ_SCOPE, { headers: { 'Cache-Control': 'no-cache' } })
    if (!res.ok) throw new FhirPersonError(502, `Searching Persons failed upstream (HTTP ${res.status})`)
    const bundle: unknown = await res.json()
    persons.push(...bundleResources(bundle, isUpstreamPerson))
    url = nextPageUrl(bundle, base)
  }
  return persons
}

export async function personsLinkedTo(serverName: string, resourceType: 'Patient' | 'RelatedPerson', id: string): Promise<string[]> {
  const params = new URLSearchParams({ [resourceType.toLowerCase()]: `${resourceType}/${id}` })
  return (await findPersons(await serverBase(serverName), params)).map((person) => person.id)
}

export async function searchPersons(serverName: string, query: FhirPersonSearchQueryType): Promise<AdminFhirPersonType[]> {
  const params = new URLSearchParams()
  if (query._id) params.set('_id', query._id)
  if (query.name) params.set('name', query.name)
  if (query.identifier) params.set('identifier', query.identifier)
  if (query.email) params.set('telecom', `email|${query.email}`)
  return (await findPersons(await serverBase(serverName), params)).map(adminView)
}

export async function readPerson(serverName: string, personId: string): Promise<AdminFhirPersonType> {
  return adminView(await readUpstream(await serverBase(serverName), personId, SHL_READ_SCOPE))
}

export async function createPerson(serverName: string, request: CreateFhirPersonRequestType): Promise<AdminFhirPersonType> {
  const base = await serverBase(serverName)
  const person = {
    resourceType: 'Person',
    active: true,
    name: [{ use: 'official', family: request.lastName, given: [request.firstName], text: `${request.firstName} ${request.lastName}` }],
    ...(request.email && { telecom: [{ system: 'email', value: request.email, use: 'work' }] }),
    ...(request.identifier && request.identifier.length > 0 && { identifier: request.identifier }),
  }
  const res = await upstream(`${base}/Person`, SHL_WRITE_SCOPE, { method: 'POST', body: person, headers: { Prefer: 'return=representation' } })
  return adminView(await personFrom(res, 'Creating the Person'))
}

function validLink(reference: string): string {
  const target = referenceTarget(reference)
  if (!target || !Value.Check(PersonLinkTarget, target.type) || !isFhirId(target.id)) {
    throw new FhirPersonError(400, `${reference} is not a Patient, Practitioner or RelatedPerson reference`)
  }
  return `${target.type}/${target.id}`
}

type RequestedLink = FhirPersonLinksRequestType['links'][number]

const personLink = ({ reference, display, assurance }: RequestedLink) => ({
  target: { reference: validLink(reference), ...(display && { display }) },
  assurance,
})

/** Read-modify-write of Person.link, guarded by the version read so a concurrent edit is not overwritten. */
async function changeLinks(serverName: string, personId: string, change: (stored: unknown[]) => unknown[]): Promise<AdminFhirPersonType> {
  const base = await serverBase(serverName)
  const current = await readUpstream(base, personId, SHL_WRITE_SCOPE)
  const versionId = isRecord(current.meta) && typeof current.meta.versionId === 'string' ? current.meta.versionId : undefined
  const res = await upstream(personUrl(base, personId), SHL_WRITE_SCOPE, {
    method: 'PUT',
    body: { ...current, link: change(Array.isArray(current.link) ? current.link : []) },
    headers: { Prefer: 'return=representation', ...(versionId && { 'If-Match': `W/"${versionId}"` }) },
  })
  const updated = adminView(await personFrom(res, 'Updating the Person'))
  await personChanged(personId)
  return updated
}

export function replacePersonLinks(serverName: string, personId: string, request: FhirPersonLinksRequestType): Promise<AdminFhirPersonType> {
  const links = request.links.map(personLink)
  return changeLinks(serverName, personId, () => links)
}

/** Adds one link and leaves the stored ones as they are. */
export function addPersonLink(serverName: string, personId: string, link: RequestedLink): Promise<AdminFhirPersonType> {
  const added = personLink(link)
  return changeLinks(serverName, personId, (stored) => [...stored, added])
}
