// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { requireRecord } from '@proxy-smart/guards'
import { PRODUCT } from '@proxy-smart/site-kit'
import { deploymentIdentity, withPublicIdentity } from '../src/lib/capability-identity'
import { getRuntimeBrandConfig } from '../src/lib/runtime-config'

const PROXY_BASE = 'https://api.example.com/proxy-smart-backend/hapi-fhir-server/R4'
const BRAND = { ...getRuntimeBrandConfig(), name: 'Example Health', identifier: 'https://example.org', identifierSystem: 'urn:ietf:rfc:3986' }
const DEPLOYMENT = deploymentIdentity(BRAND)
const IMPLEMENTATION = { description: 'Clinical records', url: PROXY_BASE }

function upstreamStatement(base: string): string {
  return JSON.stringify({
    resourceType: 'CapabilityStatement',
    text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">HAPI FHIR Server</div>' },
    name: 'RestServer',
    status: 'active',
    publisher: 'Not provided',
    software: { name: 'HAPI FHIR Server', version: '8.6.5' },
    implementation: { description: 'HAPI FHIR R4 Server', url: `${base}/` },
    fhirVersion: '4.0.1',
    rest: [{
      mode: 'server',
      operation: [{ name: 'meta', definition: `${base}/OperationDefinition/Multi-it-meta` }],
      resource: [{ type: 'Patient', profile: 'http://hl7.org/fhir/StructureDefinition/Patient' }],
    }],
  })
}

const served = (body: string) => requireRecord(JSON.parse(withPublicIdentity(body, DEPLOYMENT, IMPLEMENTATION)), 'statement')

describe('withPublicIdentity', () => {
  it('names the product as the software and the brand as publisher and custodian', () => {
    const statement = served(upstreamStatement(PROXY_BASE))
    expect(statement.software).toEqual({ name: PRODUCT.name })
    expect(statement.publisher).toBe('Example Health')
    expect(statement.implementation).toEqual({
      ...IMPLEMENTATION,
      custodian: { identifier: { system: 'urn:ietf:rfc:3986', value: 'https://example.org' }, display: 'Example Health' },
    })
    expect(statement.name).toBeUndefined()
    expect(statement.text).toBeUndefined()
    expect(JSON.stringify(statement)).not.toContain('HAPI')
    expect(JSON.stringify(statement)).not.toContain('8.6.5')
  })

  it.each([
    ['a private address', 'http://172.23.0.4:8080/fhir'],
    ['an internal host name', 'http://hapi-fhir:8080/fhir'],
  ])('serves the proxy base where the upstream declares %s as its own', (_label, upstreamBase) => {
    const body = JSON.stringify(served(upstreamStatement(upstreamBase)))
    expect(body).not.toContain(upstreamBase)
    expect(JSON.parse(body)).toMatchObject({
      implementation: { url: PROXY_BASE },
      rest: [{ operation: [{ definition: `${PROXY_BASE}/OperationDefinition/Multi-it-meta` }] }],
    })
  })

  it('keeps everything a client negotiates with', () => {
    expect(served(upstreamStatement(PROXY_BASE))).toMatchObject({
      status: 'active',
      fhirVersion: '4.0.1',
      rest: [{ mode: 'server', resource: [{ type: 'Patient', profile: 'http://hl7.org/fhir/StructureDefinition/Patient' }] }],
    })
  })

  it('passes a body that is not a CapabilityStatement through untouched', () => {
    const outcome = JSON.stringify({ resourceType: 'OperationOutcome', issue: [] })
    expect(withPublicIdentity(outcome, DEPLOYMENT, IMPLEMENTATION)).toBe(outcome)
    expect(withPublicIdentity('<html>bad gateway</html>', DEPLOYMENT, IMPLEMENTATION)).toBe('<html>bad gateway</html>')
  })
})
