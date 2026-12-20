// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isAbsoluteUri, trimTrailingSlashes } from './url'

export const FHIR_ID_PATTERN = /^[A-Za-z0-9\-.]{1,64}$/

// "." and ".." are valid FHIR ids but walk a URL path.
export function isFhirId(id: string | undefined): id is string {
  return id !== undefined && FHIR_ID_PATTERN.test(id) && !/^\.+$/.test(id)
}

const FHIR_PATH_SEGMENT = /^[A-Za-z0-9_$.-]+$/

/** A path relative to a FHIR base whose segments are types, ids, `_` keywords or `$` operations: nothing encoded, no dot segments. */
export function isPlainFhirPath(path: string): boolean {
  return path.split('/').every((segment) => FHIR_PATH_SEGMENT.test(segment) && !/^\.+$/.test(segment))
}

/** A literal reference, read: its type and id, the version it pins, and the server base an absolute one names. */
export interface FhirReference {
  type: string
  id: string
  version?: string
  /** Without a trailing slash; absent for a relative reference. */
  base?: string
}

const LITERAL_REFERENCE_RE = /^(?:(.+)\/)?([A-Z][A-Za-z]+)\/([^/]+?)(?:\/_history\/([^/]+))?$/

/**
 * `Type/id`, optionally `/_history/version`, relative or under an absolute base (FHIR R4 §2.3.0).
 * Null for urn:, contained (#) and conditional (?) references and for an id or version FHIR does not allow.
 */
export function parseFhirReference(reference: string): FhirReference | null {
  if (/[?#]/.test(reference)) return null
  const match = LITERAL_REFERENCE_RE.exec(reference)
  if (!match) return null
  const [, base, type, id, version] = match
  if (!isFhirId(id) || (version !== undefined && !isFhirId(version))) return null
  if (base !== undefined && !isAbsoluteUri(base)) return null
  return { type, id, ...(version !== undefined && { version }), ...(base !== undefined && { base }) }
}

export interface ReferenceTarget {
  type: string
  id: string
  /** Relative, or absolute under the server's own base. */
  local: boolean
}

/** The `Type/id` a literal reference names, and whether it is on `serverUrl`; null when it names nothing on its base. */
export function literalReferenceTarget(reference: string, serverUrl: string): ReferenceTarget | null {
  const parsed = parseFhirReference(reference)
  if (!parsed) return null
  const { type, id, base } = parsed
  if (base === undefined) return { type, id, local: true }
  const server = trimTrailingSlashes(serverUrl)
  if (server && base === server) return { type, id, local: true }
  // Under the server's own base, a reference is Type/id directly, never deeper.
  if (server && reference.startsWith(`${server}/`)) return null
  return { type, id, local: false }
}

/** The `Type/id` a literal reference names, wherever it points. */
export function referenceTarget(reference: string): Pick<ReferenceTarget, 'type' | 'id'> | null {
  const parsed = parseFhirReference(reference)
  return parsed && { type: parsed.type, id: parsed.id }
}
