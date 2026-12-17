// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { withImagingAccess, type ImagingDiscoveryDeps } from '../src/lib/imaging/discovery'

const document = { capabilities: ['launch-ehr', 'permission-v2'] }
const deps = (overrides: Partial<ImagingDiscoveryDeps> = {}): ImagingDiscoveryDeps => ({
  operatorCapabilities: () => null,
  hasDicomServer: () => true,
  imagingServer: async () => 'imaging',
  searchesImagingStudies: async () => true,
  ...overrides,
})
const capabilitiesOf = async (server: string, overrides?: Partial<ImagingDiscoveryDeps>) =>
  (await withImagingAccess(document, server, deps(overrides))).capabilities

describe('smart-imaging-access in SMART discovery', () => {
  it('is advertised by the FHIR server whose ImagingStudies govern the images', async () => {
    expect(await capabilitiesOf('imaging')).toEqual([...document.capabilities, 'smart-imaging-access'])
  })

  it('is not advertised by another FHIR server, whose tokens reach no images', async () => {
    expect(await capabilitiesOf('clinical')).toEqual(document.capabilities)
  })

  it('is not advertised without a DICOM server or ImagingStudy search', async () => {
    expect(await capabilitiesOf('imaging', { hasDicomServer: () => false })).toEqual(document.capabilities)
    expect(await capabilitiesOf('imaging', { searchesImagingStudies: async () => false })).toEqual(document.capabilities)
  })

  it('leaves a capability list the operator set as it is', async () => {
    expect(await capabilitiesOf('imaging', { operatorCapabilities: () => ['launch-ehr'] })).toEqual(document.capabilities)
  })
})
