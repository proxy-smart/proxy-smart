// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterAll, afterEach } from 'bun:test'
import { runInTenant } from '../src/lib/tenant-context'
import { idpConfigUrlRejection, ldapUrlRejection, tenantUrlRejection } from '../src/lib/url-validation'
import { serverUrlRejection } from '../src/routes/fhir-servers/server-view'
import { upstreamFetch } from '../src/lib/upstream-fetch'

const ACME = { realm: 'acme', origin: 'https://acme.example.org' }
const inTenant = <T>(fn: () => Promise<T>) => runInTenant(ACME, fn)

describe('outbound URLs a tenant admin registers', () => {
  it('leaves the deployment realm as it is', async () => {
    expect(await tenantUrlRejection('http://10.0.0.5/wado')).toBeUndefined()
    expect(await ldapUrlRejection('ldap://ldap.corp.internal')).toBeUndefined()
    expect(await idpConfigUrlRejection({ tokenUrl: 'http://keycloak:8080/token' })).toBeUndefined()
    expect(await serverUrlRejection('http://hapi:8080/fhir')).toBeUndefined()
  })

  it('refuses internal, loopback, metadata and single-label hosts inside a tenant', async () => {
    for (const url of ['http://10.0.0.5/wado', 'http://127.0.0.1:8445/fhir', 'http://169.254.169.254/latest/meta-data', 'http://keycloak:8080/auth', 'http://backend.proxy-smart.internal/fhir', 'http://[::1]/fhir']) {
      expect(await inTenant(() => tenantUrlRejection(url))).toStartWith('URL rejected:')
    }
    expect(await inTenant(() => tenantUrlRejection('https://93.184.216.34/dicom-web'))).toBeUndefined()
    expect(await inTenant(() => serverUrlRejection('http://hapi:8080/fhir'))).toStartWith('URL rejected:')
    expect(await inTenant(() => serverUrlRejection('https://93.184.216.34/fhir'))).toBeUndefined()
  })

  it('checks every URL of an identity provider config and every LDAP connection URL', async () => {
    expect(await inTenant(() => idpConfigUrlRejection({ authorizationUrl: 'https://93.184.216.34/auth', tokenUrl: 'http://169.254.169.254/token', clientId: 'not-a-url' })))
      .toMatch(/^tokenUrl: URL rejected:/)
    expect(await inTenant(() => idpConfigUrlRejection({ jwksUrl: 'https://93.184.216.34/jwks', clientSecret: 'x' }))).toBeUndefined()
    expect(await inTenant(() => ldapUrlRejection('ldaps://93.184.216.34:636 ldap://10.0.0.9'))).toMatch(/ldap:\/\/10\.0\.0\.9/)
    expect(await inTenant(() => ldapUrlRejection('ldaps://93.184.216.34:636'))).toBeUndefined()
    expect(await inTenant(() => ldapUrlRejection('https://93.184.216.34'))).toMatch(/URL rejected: Protocol 'https:' is not allowed/)
  })
})

describe('upstream calls inside a tenant', () => {
  const calls: { url: string, redirect: RequestRedirect | undefined }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), redirect: init?.redirect })
      return new Response('ok')
    },
    { preconnect: realFetch.preconnect },
  )
  afterEach(() => { calls.length = 0 })
  afterAll(() => { globalThis.fetch = realFetch })

  it('refuses a non-public target at call time and does not follow redirects', async () => {
    await expect(inTenant(() => upstreamFetch('http://10.0.0.5/fhir/Patient'))).rejects.toThrow(/URL rejected/)
    await inTenant(() => upstreamFetch('https://93.184.216.34/fhir/Patient'))
    expect(calls).toEqual([{ url: 'https://93.184.216.34/fhir/Patient', redirect: 'manual' }])
  })

  it('leaves the deployment realm untouched', async () => {
    await upstreamFetch('http://10.0.0.5/fhir/Patient')
    expect(calls).toEqual([{ url: 'http://10.0.0.5/fhir/Patient', redirect: undefined }])
  })
})
