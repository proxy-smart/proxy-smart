// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { logger } from '@/lib/logger'
import { upstreamAuthHeader } from '@/lib/http-auth'
import { isErrnoException } from '@/lib/type-guards'
import { getDefaultDicomServer } from '@/lib/dicom-server-config'
import type { DicomServerConfigType, PacsStatusType } from '@/schemas'
import { upstreamFetch } from '@/lib/upstream-fetch'
import { isUpstreamTimeout } from '@/lib/resilience/unavailable'
import { trimTrailingSlashes } from '@proxy-smart/guards'

const PROBE_TIMEOUT_MS = 5_000
const TLS_FAILURE = /certificate|CERT_|SSL|TLS/i

export function pacsAuthHeader(server: DicomServerConfigType | null | undefined): string | null {
  return server ? upstreamAuthHeader(server) : config.dicomweb.upstreamAuth
}

/** Public DICOMweb base a client uses to reach one DICOM server through the proxy */
export function dicomwebProxyBase(serverId: string): string {
  return `${config.baseUrl}/dicomweb/servers/${encodeURIComponent(serverId)}`
}

/** Node reports ECONNREFUSED / "fetch failed"; Bun reports code ConnectionRefused */
export function isConnectionRefused(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : ''
  return (isErrnoException(err) && ['ECONNREFUSED', 'ConnectionRefused'].includes(err.code)) || msg.includes('ECONNREFUSED') || msg.includes('fetch failed')
}

/** Probe failure reason without the raw error, which can carry upstream host names */
function unreachableReason(err: unknown): string {
  if (isUpstreamTimeout(err)) return `No response within ${PROBE_TIMEOUT_MS / 1000} s`
  if (isConnectionRefused(err)) return 'Connection refused — is the PACS server running?'
  const msg = err instanceof Error ? err.message : ''
  const errno = isErrnoException(err) ? err : undefined
  if ((errno && ['ENOTFOUND', 'EAI_AGAIN'].includes(errno.code)) || msg.includes('ENOTFOUND')) return 'PACS host name does not resolve'
  if (TLS_FAILURE.test(msg) || (errno && TLS_FAILURE.test(errno.code))) return 'TLS handshake with the PACS failed'
  return 'Upstream request failed'
}

/** Lightweight QIDO-RS probe: is a PACS configured and can the proxy reach it? */
export async function probePacs(explicitServer?: DicomServerConfigType | null): Promise<PacsStatusType> {
  const server = explicitServer ?? getDefaultDicomServer()
  const base = server?.baseUrl ?? (config.dicomweb.enabled ? config.dicomweb.baseUrl : undefined)
  if (!base) {
    return { configured: false, reachable: null, message: 'DICOMweb is not configured. No PACS connection available.' }
  }

  const headers = new Headers()
  const auth = pacsAuthHeader(server)
  if (auth) headers.set('authorization', auth)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)

  try {
    const resp = await upstreamFetch(`${trimTrailingSlashes(base)}/studies?limit=1`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })
    return {
      configured: true,
      // 401 means the PACS is up but rejects the configured credentials
      reachable: resp.ok || resp.status === 401,
      message: resp.ok
        ? 'PACS is available'
        : resp.status === 401
          ? 'PACS is reachable but rejected the configured credentials (HTTP 401)'
          : `PACS responded with HTTP ${resp.status}`,
    }
  } catch (err) {
    logger.fhir.warn('PACS health probe failed', { serverId: server?.id, base, error: err instanceof Error ? err.message : String(err) })
    return { configured: true, reachable: false, message: `Cannot reach PACS: ${unreachableReason(err)}` }
  } finally {
    clearTimeout(timeout)
  }
}
