// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '../../config'
import { getDefaultDicomServer } from '../dicom-server-config'
import { getServerCapabilities, isInteractionSupported } from '../fhir-capabilities'
import { getDefaultFhirServer } from '../fhir-server-store'

/** SMART Imaging Access: this FHIR endpoint serves ImagingStudy and its token retrieves the images. */
export const IMAGING_CAPABILITY = 'smart-imaging-access'

export interface ImagingDiscoveryDeps {
  operatorCapabilities: () => readonly string[] | null | undefined
  hasDicomServer: () => boolean
  imagingServer: () => Promise<string | null>
  searchesImagingStudies: () => Promise<boolean>
}

const deployment: ImagingDiscoveryDeps = {
  operatorCapabilities: () => config.smart.capabilities,
  hasDicomServer: () => getDefaultDicomServer() !== null,
  imagingServer: async () => (await getDefaultFhirServer())?.identifier ?? null,
  searchesImagingStudies: async () => {
    const server = await getDefaultFhirServer()
    const capabilities = server ? await getServerCapabilities(server.url, server.identifier) : null
    return capabilities !== null && isInteractionSupported(capabilities, 'ImagingStudy', 'GET', true)
  },
}

/** A capability list the operator set stands as written. */
export async function withImagingAccess<T extends { capabilities: string[] }>(
  document: T,
  serverIdentifier: string,
  deps: ImagingDiscoveryDeps = deployment,
): Promise<T> {
  const offered = !deps.operatorCapabilities()
    && deps.hasDicomServer()
    && await deps.imagingServer() === serverIdentifier
    && await deps.searchesImagingStudies()
  return offered ? { ...document, capabilities: [...document.capabilities, IMAGING_CAPABILITY] } : document
}
