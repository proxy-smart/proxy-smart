// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { trimTrailingSlashes } from '@proxy-smart/guards'
import type { DicomServerConfigType } from '@/schemas'
import { dicomwebProxyBase } from '../dicom-pacs'
import { isRecord } from '../type-guards'

const DICOMWEB_CONNECTIONS: ReadonlySet<unknown> = new Set(['dicom-wado-rs', 'dicom-qido-rs', 'dicom-stow-rs'])

function present(resource: unknown, addresses: ReadonlyMap<string, string>): unknown {
  if (!isRecord(resource)) return resource
  if (resource.resourceType === 'Endpoint') {
    const { connectionType, address } = resource
    const proxied = typeof address === 'string' ? addresses.get(trimTrailingSlashes(address)) : undefined
    return proxied && isRecord(connectionType) && DICOMWEB_CONNECTIONS.has(connectionType.code) ? { ...resource, address: proxied } : resource
  }
  if (resource.resourceType === 'Bundle' && Array.isArray(resource.entry)) {
    return {
      ...resource,
      entry: resource.entry.map((entry: unknown) =>
        isRecord(entry) && entry.resource !== undefined ? { ...entry, resource: present(entry.resource, addresses) } : entry),
    }
  }
  if (!Array.isArray(resource.contained)) return resource
  return { ...resource, contained: resource.contained.map((contained: unknown) => present(contained, addresses)) }
}

/** FHIR answers name the PACS by its own address; apps reach it, with their token, through this proxy only. */
export function withProxyDicomEndpoints(
  body: unknown,
  servers: readonly DicomServerConfigType[],
  proxyBase: (serverId: string) => string = dicomwebProxyBase,
): unknown {
  if (servers.length === 0) return body
  return present(body, new Map(servers.map((server) => [trimTrailingSlashes(server.baseUrl), proxyBase(server.id)])))
}
