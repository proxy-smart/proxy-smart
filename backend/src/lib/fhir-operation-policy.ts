// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { hasSystemScope, parseTokenScopes } from '@proxy-smart/auth'
import { parseFhirPath } from './fhir-capabilities'
import { logger } from './logger'
import { operationOutcome } from './fhir-operation-outcome'
import type { AccessControlResult } from './smart-access-control'

/** Server administration: no SMART grant covers these, whatever its scopes say. */
const ADMINISTRATIVE_OPERATIONS: ReadonlySet<string> = new Set([
  'expunge',
  'reindex',
  'reindex-terminology',
  'perform-reindexing-pass',
  'mark-all-resources-for-reindexing',
  'get-resource-counts',
  'invalidate-expansion',
  'upload-external-code-system',
  'apply-codesystem-delta-add',
  'apply-codesystem-delta-remove',
  'trigger-subscription',
])

/** HAPI's own server operations (merges, reindexing, terminology jobs) share this prefix. */
const ADMINISTRATIVE_OPERATION_PREFIX = 'hapi.fhir.'

export function isAdministrativeOperation(operation: string): boolean {
  return ADMINISTRATIVE_OPERATIONS.has(operation) || operation.startsWith(ADMINISTRATIVE_OPERATION_PREFIX)
}

/** SMART Bulk Data reserves export for backend services, which hold system scopes. */
export const SYSTEM_SCOPE_OPERATIONS: ReadonlySet<string> = new Set(['export', 'export-poll-status'])

/** Operations answering with record content or changes outside a Bundle of resources, which no consent screen can check. */
export const UNSCREENABLE_OPERATIONS: ReadonlySet<string> = new Set(['diff', 'meta', 'meta-add', 'meta-delete'])

/** Operations that only read and answer with a Bundle of records, so they can be fetched like a read while access is still being decided. */
const RECORD_READ_OPERATIONS: ReadonlySet<string> = new Set(['everything'])

export function isRecordReadOperation(method: string, resourcePath: string): boolean {
  return method === 'GET' && RECORD_READ_OPERATIONS.has(parseFhirPath(resourcePath, method).operationName ?? '')
}

const DESTRUCTIVE_DELETE_PARAMS = ['_expunge', '_cascade'] as const

export interface OperationPolicyRequest {
  resourcePath: string
  method: string
  queryString: string
  tokenPayload: Record<string, unknown>
}

function forbidden(diagnostics: string): AccessControlResult {
  return {
    allowed: false,
    status: 403,
    body: operationOutcome('forbidden', diagnostics),
  }
}

/** Runs before scope enforcement and ignores its mode: these refusals are not a scope question. */
export function enforceOperationPolicy(req: OperationPolicyRequest): AccessControlResult {
  const ctx = parseFhirPath(req.resourcePath.split('?')[0], req.method)
  const operation = ctx.isOperation ? ctx.operationName : null

  if (operation && isAdministrativeOperation(operation)) {
    logger.fhir.warn('Refused an administrative FHIR operation', { operation, path: req.resourcePath, sub: req.tokenPayload.sub })
    return forbidden(`$${operation} is a server administration operation and is not available through this proxy`)
  }

  if (operation && SYSTEM_SCOPE_OPERATIONS.has(operation) && !hasSystemScope(parseTokenScopes(req.tokenPayload))) {
    return forbidden(`$${operation} requires a system-level scope (SMART Backend Services)`)
  }

  if (req.method === 'DELETE' && req.queryString.length > 1) {
    const params = new URLSearchParams(req.queryString)
    const refused = DESTRUCTIVE_DELETE_PARAMS.find((p) => params.has(p))
    if (refused) return forbidden(`${refused} is not available through this proxy`)
  }

  return { allowed: true }
}
