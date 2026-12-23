// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { parseFhirPath } from './fhir-capabilities'

/** `_include` and `_revinclude` with any modifier: each adds records of other types to a search's answer. */
export const INCLUDE_PARAM_RE = /^_(rev)?include(:|$)/

export function queryParams(queryString: string): URLSearchParams {
  return new URLSearchParams(queryString.startsWith('?') ? queryString.slice(1) : queryString)
}

export const PRESENTATION_PARAMS: ReadonlySet<string> = new Set(['_format', '_pretty'])

/** A query kept to what shapes the answer's serialization, never what the request does. */
export function presentationQuery(queryString: string): string {
  const kept = new URLSearchParams([...queryParams(queryString)].filter(([name]) => PRESENTATION_PARAMS.has(name)))
  return kept.size > 0 ? `?${kept}` : ''
}

/** The parameters a POST `_search` sends as a form; none for any other request. */
export function formParams(resourcePath: string, method: string, body: string | undefined): URLSearchParams {
  const searchesByForm = method === 'POST' && parseFhirPath(resourcePath, method).isSearchEndpoint
  return new URLSearchParams(searchesByForm && body ? body : '')
}

export function searchParamNames(resourcePath: string, method: string, queryString: string, body: string | undefined): string[] {
  return [...queryParams(queryString).keys(), ...formParams(resourcePath, method, body).keys()]
}

/** The one resource type a request's records have, or null when they can be of several: an operation, or a search that includes others. */
export function requestResourceType(resourcePath: string, method: string, paramNames: Iterable<string> = []): string | null {
  const queryStart = resourcePath.indexOf('?')
  const fhirPath = queryStart === -1 ? resourcePath : resourcePath.slice(0, queryStart)
  const path = parseFhirPath(fhirPath, method)
  if (path.isOperation) return null
  const names = [...paramNames, ...(queryStart === -1 ? [] : queryParams(resourcePath.slice(queryStart)).keys())]
  return names.some((name) => INCLUDE_PARAM_RE.test(name)) ? null : path.resourceType
}
