// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Authorization for the DICOMweb proxy. A study is reachable exactly when the caller can read its
 * ImagingStudy through the FHIR proxy, so the scope, compartment, consent and tenant decisions
 * that govern the record also govern its images. Decisions are cached per token and study, since
 * one viewer session fetches hundreds of frames of the same study.
 */

import { UPSTREAM_PAGE_SIZE } from './fhir-bundle'
import { sha256 } from './hash'
import { hasSystemScope, isSystemScope, parseTokenScopes } from '@proxy-smart/auth'
import { refusal, upstreamUnverifiable, type AccessDecision, type Refusal } from './access-decision'
import { logger } from './logger'
import type { CallerIdentity } from './caller-identity'
import { trimTrailingSlashes } from '@proxy-smart/guards'
import { parseResourceScope, resolveScopeGrant } from './smart-scope-grants'
import type { FhirCaller } from './fhir-request-pipeline'
import { narrowAttribute, withoutStudyFilter } from './dicom-attributes'
import { inspectStowBody, type InspectedUpload } from './stow-inspection'
import { studyFiling, type StudyAccess } from './imaging/study-filing'

export type DicomAccessMode = 'enforce' | 'audit-only' | 'disabled'

export interface ImagingStudySearch {
  status: number
  studyUids: string[]
  /** The query string of the next page, when there is one. */
  next?: string
}

export interface DicomAccessDeps {
  mode: () => DicomAccessMode
  /** ImagingStudy search through the FHIR request pipeline, as the caller; `query` is the FHIR query string. */
  searchImagingStudies: (caller: FhirCaller, query: string) => Promise<ImagingStudySearch>
  callerIdentity: (caller: Record<string, unknown>, authHeader: string) => Promise<CallerIdentity>
  /** Whether this patient's record refuses new data, its holding consent withdrawn; null when unknown. */
  refusesNewData: (patientId: string, authHeader: string) => Promise<boolean | null>
  /** Whether any ImagingStudy, whoever's, names this study; null when unknown. */
  studyFiled: (studyUid: string) => Promise<boolean | null>
}

/** `studyUids`: the studies a narrowed search may answer with. */
export type DicomAccessDecision = AccessDecision<{ rewrittenQuery?: string; emptyResult?: true; studyUids?: string[] }>

const STUDY_PATH = /^\/studies\/([0-9.]+)(?:\/|$)/
const DECISION_TTL_MS = 5 * 60 * 1000
/** Short, because a study uploaded a moment ago has no ImagingStudy yet and must not stay refused. */
const NOT_FOUND_TTL_MS = 30 * 1000
const MAX_CACHED_DECISIONS = 20_000
/** Pages of studies read per caller, up to 1000 studies. */
const STUDY_SEARCH_PAGES = 10
/** FHIR answers that refuse the caller on the merits; any other non-200 means the lookup itself failed. */
const REFUSING_STATUSES = new Set([401, 403])

const decisions = new Map<string, { access: StudyAccess; expiresAt: number }>()
const inflight = new Map<string, Promise<StudyAccess>>()

export function clearDicomAccessCache(): void {
  decisions.clear()
  inflight.clear()
}

const DICOMWEB_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9.,_-]*$/
const STOW_PATH = /^\/?studies(?:\/[0-9.]+)?\/?$/

/** Only plain segments reach the PACS, whatever the mode, and stores go to studies or one study. */
export function dicomwebPathRefusal(subPath: string, method: string): Refusal | null {
  const segments = subPath.replace(/^\/+/, '').replace(/\/$/, '').split('/')
  if (segments.some((segment) => !DICOMWEB_SEGMENT.test(segment))) {
    return refusal('A DICOMweb path is made of UIDs and DICOMweb resource names only.', 'invalid_request', 400)
  }
  if (method !== 'GET' && method !== 'HEAD' && !STOW_PATH.test(subPath)) {
    return refusal('Instances are stored at studies or studies/{StudyInstanceUID} only.', 'invalid_request', 400)
  }
  return null
}

/** The study a DICOMweb path is about, or null for a search above study level. */
export function studyUidOf(subPath: string): string | null {
  return STUDY_PATH.exec(subPath)?.[1] ?? null
}

export function isSystemGrant(caller: Record<string, unknown>): boolean {
  const scopes = [...parseTokenScopes(caller)]
  return scopes.length > 0 && scopes.every((s) => !s.includes('/') || isSystemScope(s)) && hasSystemScope(scopes)
}

/** Imaging is stored only under an unconstrained grant to create ImagingStudies, whatever the token's context. */
function grantsImagingStudyCreate(caller: Record<string, unknown>): boolean {
  return resolveScopeGrant(parseTokenScopes(caller), 'ImagingStudy', 'POST', 'ImagingStudy').kind === 'full'
}

const IMAGING_STUDY = 'ImagingStudy'
const QIDO_PATH = /\/(?:series|instances)\/?$/

/** SMART Imaging Access maps ImagingStudy `r` to retrieval and `s` to search. */
type ImagingPermission = 'retrieve' | 'search'

/** The scopes under which finding a study means it may be retrieved: each ImagingStudy `r` grant, and no `s` without one. */
function retrievalScopes(scopes: Iterable<string>): string[] {
  return [...scopes].flatMap((scope) => {
    const parsed = parseResourceScope(scope)
    if (!parsed || (parsed.resourceType !== '*' && parsed.resourceType !== IMAGING_STUDY)) return [scope]
    if (resolveScopeGrant([scope], IMAGING_STUDY, 'GET', `${IMAGING_STUDY}/id`).kind === 'none') return []
    const constraint = scope.indexOf('?')
    return [`${parsed.context}/${IMAGING_STUDY}.rs${constraint === -1 ? '' : scope.slice(constraint)}`]
  })
}

function callerFor(permission: ImagingPermission, caller: Record<string, unknown>, authHeader: string): FhirCaller {
  if (permission === 'search') return { tokenPayload: caller, authHeader }
  return { tokenPayload: { ...caller, scope: retrievalScopes(parseTokenScopes(caller)).join(' ') }, authHeader }
}

function tokenKey(caller: Record<string, unknown>, authHeader: string): string {
  if (typeof caller.jti === 'string' && caller.jti) return caller.jti
  return sha256(authHeader)
}

function expiryFor(caller: Record<string, unknown>, access: StudyAccess): number {
  const now = Date.now()
  const ttl = access === 'readable' ? DECISION_TTL_MS : NOT_FOUND_TTL_MS
  const exp = typeof caller.exp === 'number' ? caller.exp * 1000 : now + ttl
  return Math.min(exp, now + ttl)
}

function accessOf(result: ImagingStudySearch, studyUid: string): StudyAccess {
  if (result.status === 200) return result.studyUids.includes(studyUid) ? 'readable' : 'unreadable'
  return REFUSING_STATUSES.has(result.status) ? 'unreadable' : 'unverifiable'
}

/** Whether the caller finds this study as an ImagingStudy, asked afresh; an unverifiable answer is never cached. */
export function findStudy(caller: FhirCaller, studyUid: string, search: DicomAccessDeps['searchImagingStudies']): Promise<StudyAccess> {
  return search(caller, `identifier=urn:oid:${studyUid}&_count=1`)
    .then((result) => accessOf(result, studyUid))
    .catch((): StudyAccess => 'unverifiable')
}

async function studyAccess(
  caller: Record<string, unknown>,
  authHeader: string,
  studyUid: string,
  permission: ImagingPermission,
  deps: DicomAccessDeps,
): Promise<StudyAccess> {
  const key = `${tokenKey(caller, authHeader)}|${permission}|${studyUid}`
  const cached = decisions.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.access

  const pending = inflight.get(key)
  if (pending) return pending

  const lookup = findStudy(callerFor(permission, caller, authHeader), studyUid, deps.searchImagingStudies)
    .then((access) => {
      if (access === 'unverifiable') return access
      if (decisions.size >= MAX_CACHED_DECISIONS) decisions.clear()
      decisions.set(key, { access, expiresAt: expiryFor(caller, access) })
      return access
    })
    .finally(() => inflight.delete(key))
  inflight.set(key, lookup)
  return lookup
}

function refuse(mode: DicomAccessMode, reason: string, detail: Record<string, unknown>): DicomAccessDecision {
  logger.fhir.warn('DICOMweb access refused', { reason, ...detail, wouldDeny: mode !== 'enforce' })
  if (mode !== 'enforce') return { allowed: true }
  return refusal('You do not have access to this imaging study.')
}

function unverifiable(mode: DicomAccessMode, detail: Record<string, unknown>): DicomAccessDecision {
  logger.fhir.warn('DICOMweb access unverifiable: the ImagingStudy lookup failed', { ...detail, wouldDeny: mode !== 'enforce' })
  if (mode !== 'enforce') return { allowed: true }
  return upstreamUnverifiable('Access to this imaging study could not be checked right now. Please try again.')
}

/** A study-level decision: served, refused on the merits, or unverifiable because the lookup failed. */
async function decideStudy(
  caller: Record<string, unknown>,
  authHeader: string,
  studyUid: string,
  permission: ImagingPermission,
  mode: DicomAccessMode,
  reason: string,
  deps: DicomAccessDeps,
): Promise<DicomAccessDecision> {
  const access = await studyAccess(caller, authHeader, studyUid, permission, deps)
  if (access === 'readable') return { allowed: true }
  if (access === 'unverifiable') return unverifiable(mode, { studyUid })
  return refuse(mode, reason, { studyUid })
}

/** The studies the caller can read as ImagingStudies, as the FHIR proxy answers for them. */
export async function readableStudies(caller: FhirCaller, deps: DicomAccessDeps): Promise<ImagingStudySearch> {
  const studyUids: string[] = []
  let query: string | undefined = `_count=${UPSTREAM_PAGE_SIZE}&_elements=identifier`
  for (let page = 0; query && page < STUDY_SEARCH_PAGES; page++) {
    const found: ImagingStudySearch = await deps.searchImagingStudies(caller, query).catch((): ImagingStudySearch => ({ status: 502, studyUids: [] }))
    if (found.status !== 200) return { status: found.status, studyUids: [] }
    studyUids.push(...found.studyUids)
    query = found.next
  }
  return { status: 200, studyUids }
}

/** Narrow a QIDO study search to the studies the caller can read as ImagingStudies. */
async function narrowStudySearch(
  caller: FhirCaller,
  query: string,
  mode: DicomAccessMode,
  deps: DicomAccessDeps,
): Promise<DicomAccessDecision> {
  const result = await readableStudies(caller, deps)
  if (REFUSING_STATUSES.has(result.status)) return refuse(mode, 'study search refused by FHIR access control', { status: result.status })
  if (result.status !== 200) return unverifiable(mode, { status: result.status })

  const { admitted, params } = narrowAttribute(new URLSearchParams(query), 'StudyInstanceUID', result.studyUids)
  if (mode !== 'enforce') return { allowed: true }
  if (admitted.length === 0) return { allowed: true, emptyResult: true }
  return { allowed: true, rewrittenQuery: `?${params.toString()}`, studyUids: admitted }
}

export async function authorizeDicomRead(
  caller: Record<string, unknown>,
  authHeader: string,
  subPath: string,
  query: string,
  deps: DicomAccessDeps,
): Promise<DicomAccessDecision> {
  const malformed = dicomwebPathRefusal(subPath, 'GET')
  if (malformed) return malformed
  const mode = deps.mode()
  if (mode === 'disabled') return { allowed: true }

  const studyUid = studyUidOf(subPath)
  if (studyUid) {
    const permission = QIDO_PATH.test(subPath) ? 'search' : 'retrieve'
    const decision = await decideStudy(caller, authHeader, studyUid, permission, mode, 'study not readable as an ImagingStudy', deps)
    const unfiltered = mode === 'enforce' && decision.allowed ? withoutStudyFilter(query) : null
    return unfiltered ? { allowed: true, rewrittenQuery: `?${unfiltered.toString()}` } : decision
  }

  if (trimTrailingSlashes(subPath) === '/studies') return narrowStudySearch({ tokenPayload: caller, authHeader }, query, mode, deps)

  return refuse(mode, 'search below study level without a study', { subPath })
}

export async function authorizeDicomStore(
  caller: Record<string, unknown>,
  authHeader: string,
  subPath: string,
  deps: DicomAccessDeps,
): Promise<DicomAccessDecision> {
  const malformed = dicomwebPathRefusal(subPath, 'POST')
  if (malformed) return malformed
  const mode = deps.mode()
  if (mode === 'disabled') return { allowed: true }
  if (!grantsImagingStudyCreate(caller)) return refuse(mode, 'store by a grant that cannot create ImagingStudies', {})
  const system = isSystemGrant(caller)

  const studyUid = studyUidOf(subPath)
  if (studyUid) {
    const decision = await decideStudy(caller, authHeader, studyUid, 'search', mode, 'store into a study that is not readable', deps)
    if (!decision.allowed) return decision
  }
  if (system) return { allowed: true }

  const identity = await deps.callerIdentity(caller, authHeader)
  if (!identity.patientId && !identity.practitioner) {
    return refuse(mode, 'store from an account with no record of its own', {})
  }
  if (identity.patientId) {
    const closed = await deps.refusesNewData(identity.patientId, authHeader)
    if (closed === null) return unverifiable(mode, { patientId: identity.patientId })
    if (closed) return refusal('You withdrew the consent your record is held on, so nothing can be added to it.', 'record_closed')
  }
  return { allowed: true }
}

/** An instance is stored into the study its path names, if any, and only into a study the caller can find or one no ImagingStudy names yet. */
async function admitStoredStudy(
  caller: Record<string, unknown>,
  authHeader: string,
  studyUid: string | null,
  pathStudy: string | null,
  mode: DicomAccessMode,
  deps: DicomAccessDeps,
): Promise<DicomAccessDecision> {
  if (!studyUid) return refuse(mode, 'store of a part that is not a readable DICOM instance', {})
  if (pathStudy && studyUid !== pathStudy) return refuse(mode, 'store of an instance of another study than its path names', { studyUid, pathStudy })
  const filing = await studyFiling(await studyAccess(caller, authHeader, studyUid, 'search', deps), () => deps.studyFiled(studyUid))
  if (filing === 'admitted') return { allowed: true }
  if (filing === 'unverifiable') return unverifiable(mode, { studyUid })
  return refuse(mode, 'store of an instance of a study that is not readable', { studyUid })
}

/** The body of an authorized store, passed on only as far as {@link admitStoredStudy} admits each instance in it. */
export function inspectDicomStore(
  caller: Record<string, unknown>,
  authHeader: string,
  subPath: string,
  upload: { body: ReadableStream<Uint8Array> | null; contentType: string | null },
  deps: DicomAccessDeps,
): InspectedUpload {
  const mode = deps.mode()
  if (mode === 'disabled') return { body: upload.body, refusal: () => null }
  const pathStudy = studyUidOf(subPath)
  return inspectStowBody(upload.body, upload.contentType, async (studyUid) => {
    const decision = await admitStoredStudy(caller, authHeader, studyUid, pathStudy, mode, deps)
    return decision.allowed ? null : decision
  })
}
