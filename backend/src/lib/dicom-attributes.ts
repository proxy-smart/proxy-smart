// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from '@proxy-smart/guards'

export const DICOM_TAGS = {
  SOPInstanceUID: 0x00080018,
  PatientID: 0x00100020,
  StudyInstanceUID: 0x0020000d,
  SeriesInstanceUID: 0x0020000e,
} as const

export type DicomKeyword = keyof typeof DICOM_TAGS

const KEYWORD_TAGS: ReadonlyMap<string, number> = new Map(Object.entries(DICOM_TAGS).map(([keyword, tag]) => [keyword.toLowerCase(), tag]))

/** The `GGGGEEEE` form DICOM JSON and QIDO-RS use for a tag. */
export function tagHex(tag: number): string {
  return tag.toString(16).toUpperCase().padStart(8, '0')
}

/** The tag a QIDO-RS attribute name stands for, whatever its spelling: keyword or tag, in any case, with or without a group separator. */
export function attributeTag(name: string): number | null {
  const compact = name.replace(/[\s(),]/g, '')
  if (/^[0-9a-f]{8}$/i.test(compact)) return Number.parseInt(compact, 16)
  return KEYWORD_TAGS.get(compact.toLowerCase()) ?? null
}

/** Every filter a query puts on one attribute, a list of the values each parameter matches. */
export function attributeFilters(params: URLSearchParams, keyword: DicomKeyword): string[][] {
  return [...params]
    .filter(([name]) => attributeTag(name) === DICOM_TAGS[keyword])
    .map(([, value]) => value.split(/[,\\]/).map((part) => part.trim()).filter(Boolean))
}

function withoutAttribute(params: URLSearchParams, keyword: DicomKeyword): URLSearchParams {
  return new URLSearchParams([...params].filter(([name]) => attributeTag(name) !== DICOM_TAGS[keyword]))
}

function matches(uid: string, value: string): boolean {
  if (!/[*?]/.test(value)) return uid === value
  const pattern = value.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')
  return new RegExp(`^${pattern}$`).test(uid)
}

export interface NarrowedQuery {
  /** The permitted values every filter of the query admits. */
  admitted: string[]
  /** The query with each spelling of the attribute replaced by one filter on `admitted`. */
  params: URLSearchParams
}

/** Narrows a QIDO-RS query to the permitted values of an attribute, whichever spellings and wildcards the caller's filters use. */
export function narrowAttribute(params: URLSearchParams, keyword: DicomKeyword, permitted: readonly string[]): NarrowedQuery {
  const filters = attributeFilters(params, keyword)
  const admitted = permitted.filter((uid) => filters.every((values) => values.length === 0 || values.some((value) => matches(uid, value))))
  const narrowed = withoutAttribute(params, keyword)
  narrowed.set(keyword, admitted.join(','))
  return { admitted, params: narrowed }
}

/** A query below one study without any filter on the study, which its path already names; null when it has none. */
export function withoutStudyFilter(search: string): URLSearchParams | null {
  const params = new URLSearchParams(search)
  return attributeFilters(params, 'StudyInstanceUID').length > 0 ? withoutAttribute(params, 'StudyInstanceUID') : null
}

function studyUidOfRecord(record: unknown): string | undefined {
  const element = isRecord(record) ? record[tagHex(DICOM_TAGS.StudyInstanceUID)] : undefined
  const value: unknown = isRecord(element) && Array.isArray(element.Value) ? element.Value[0] : undefined
  return typeof value === 'string' ? value : undefined
}

/** Whether every record of a DICOM XML search answer states one of the given studies. */
function xmlWithinStudies(xml: string, studyUids: readonly string[]): boolean {
  const attributes = [...xml.matchAll(/<DicomAttribute\b[^>]*\btag\s*=\s*["']0020000D["'][^>]*>\s*<Value\b[^>]*>([^<]*)<\/Value>\s*<\/DicomAttribute>/gi)]
  const mentions = xml.match(/0020000D/gi)?.length ?? 0
  const records = xml.match(/<(?:[\w.-]+:)?NativeDicomModel\b/gi)?.length ?? 0
  return attributes.length === mentions && records === mentions && (records > 0 || xml.trim() === '')
    && attributes.every(([, uid]) => studyUids.includes(uid.trim()))
}

/** A DICOM search answer kept to the given studies: JSON is filtered, XML is served when it states no other study, anything else is refused. */
export async function answerWithinStudies(response: Response, studyUids: readonly string[]): Promise<Response> {
  if (!response.ok) return response
  const contentType = response.headers.get('content-type') ?? ''
  if (!/json/i.test(contentType)) {
    const body = await response.text()
    if (xmlWithinStudies(body, studyUids)) return new Response(body || null, { status: response.status, headers: response.headers })
    return Response.json({ error: 'not_acceptable', message: 'This search is limited to the studies you can read, which needs a DICOM JSON answer. Ask for application/dicom+json.' }, { status: 406 })
  }
  const records: unknown = await response.json().catch(() => null)
  const kept = Array.isArray(records) ? records.filter((record) => studyUids.includes(studyUidOfRecord(record) ?? '')) : []
  return new Response(JSON.stringify(kept), { status: response.status, headers: { 'content-type': contentType } })
}
