// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { withProxyDicomEndpoints } from '../src/lib/imaging/endpoints'
import type { DicomServerConfigType } from '../src/schemas'
import { TEST_BASE_URL, useTestEnv } from './helpers/test-env'

const PROXY = TEST_BASE_URL
const server = (id: string, baseUrl: string): DicomServerConfigType => ({ id, name: id, baseUrl, authType: 'none' })
const SERVERS = [server('archive', 'http://archive:8042/dicom-web/'), server('main', 'http://orthanc:8042/dicom-web')]

const endpoint = (address: string, code = 'dicom-wado-rs') => ({
  resourceType: 'Endpoint',
  id: 'e1',
  status: 'active',
  connectionType: { system: 'http://terminology.hl7.org/CodeSystem/endpoint-connection-type', code },
  address,
})
const present = (body: unknown) => withProxyDicomEndpoints(body, SERVERS)

describe('DICOMweb Endpoints in FHIR answers', () => {
  useTestEnv({ BASE_URL: TEST_BASE_URL })

  it('carry the proxy address of the DICOM server they name', () => {
    expect(present(endpoint('http://orthanc:8042/dicom-web'))).toMatchObject({ id: 'e1', address: `${PROXY}/dicomweb/servers/main` })
    expect(present(endpoint('http://orthanc:8042/dicom-web/'))).toMatchObject({ address: `${PROXY}/dicomweb/servers/main` })
    expect(present(endpoint('http://archive:8042/dicom-web'))).toMatchObject({ address: `${PROXY}/dicomweb/servers/archive` })
  })

  it('are found as included entries and as contained resources, in nested Bundles too', () => {
    const study = { resourceType: 'ImagingStudy', id: 's1', contained: [endpoint('http://archive:8042/dicom-web')], endpoint: [{ reference: '#e1' }] }
    const searchset = { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: study }, { resource: endpoint('http://orthanc:8042/dicom-web'), search: { mode: 'include' } }] }
    const batch = { resourceType: 'Bundle', type: 'batch-response', entry: [{ resource: searchset, response: { status: '200' } }] }

    expect(present(batch)).toEqual({
      ...batch,
      entry: [{
        response: { status: '200' },
        resource: {
          ...searchset,
          entry: [
            { resource: { ...study, contained: [endpoint(`${PROXY}/dicomweb/servers/archive`)] } },
            { resource: endpoint(`${PROXY}/dicomweb/servers/main`), search: { mode: 'include' } },
          ],
        },
      }],
    })
  })

  it('keep their address when no configured server answers there or they are not DICOMweb', () => {
    for (const untouched of [
      endpoint('http://elsewhere.example.com/dicom-web'),
      endpoint('http://orthanc:8042/dicom-web-other'),
      endpoint('http://orthanc:8042/dicom-web', 'hl7-fhir-rest'),
      { resourceType: 'Patient', id: 'p1' },
      'not a resource',
      null,
    ]) expect(present(untouched)).toEqual(untouched)
  })
})
