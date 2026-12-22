// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { consentChangeOf, forgetConsentWrite } from '../src/lib/consent/consent-invalidation'
import { consentCache } from '../src/lib/consent/consent-cache'
import { SharedFeed, type FeedRow, type SharedFeedBackend } from '../src/lib/cache/shared-feed'
import { authorizeDicomRead, type DicomAccessDeps } from '../src/lib/dicomweb-access'

const consentResource = (patient: string) => ({ resourceType: 'Consent', status: 'active', patient: { reference: patient } })
const consent = (patient: string) => JSON.stringify(consentResource(patient))
const key = (patientId: string) => ({ serverName: 'hapi', patientId, clientId: 'app' })

describe('consent writes through the proxy', () => {
  it('ignores reads and writes of other resources', () => {
    expect(consentChangeOf({ method: 'GET', resourcePath: 'Consent/c1' })).toEqual({ kind: 'none' })
    expect(consentChangeOf({ method: 'PUT', resourcePath: 'Observation/o1', body: '{}' })).toEqual({ kind: 'none' })
  })

  it('names the patient of a newly created Consent', () => {
    expect(consentChangeOf({ method: 'POST', resourcePath: 'Consent', body: consent('Patient/p1') })).toEqual({ kind: 'patients', patientIds: ['p1'] })
  })

  it('forgets every patient for an update, patch, delete or conditional write, whose earlier patient is unknown', () => {
    for (const write of [
      { method: 'PUT', resourcePath: 'Consent/c1', body: consent('Patient/p1') },
      { method: 'PATCH', resourcePath: 'Consent/c1', body: '[]' },
      { method: 'DELETE', resourcePath: 'Consent/c1' },
      { method: 'DELETE', resourcePath: 'Consent' },
      { method: 'POST', resourcePath: 'Consent', body: '{}' },
    ]) expect(consentChangeOf(write)).toEqual({ kind: 'every' })
  })

  it('reads the Consent entries of a transaction', () => {
    const bundle = (entry: unknown[]) => JSON.stringify({ resourceType: 'Bundle', type: 'transaction', entry })
    expect(consentChangeOf({ method: 'POST', resourcePath: '', body: bundle([
      { resource: consentResource('Patient/p1'), request: { method: 'POST', url: 'Consent' } },
      { resource: consentResource('Patient/p2'), request: { method: 'POST', url: 'Consent' } },
      { request: { method: 'GET', url: 'Consent/c9' } },
    ]) })).toEqual({ kind: 'patients', patientIds: ['p1', 'p2'] })
    expect(consentChangeOf({ method: 'POST', resourcePath: '', body: bundle([{ request: { method: 'DELETE', url: 'Consent/c1' } }]) })).toEqual({ kind: 'every' })
  })

  it('drops the cached decisions a write made stale on this node at once', async () => {
    consentCache.set(key('p1'), [], 60_000)
    consentCache.set(key('p2'), [], 60_000)
    await forgetConsentWrite({ method: 'POST', resourcePath: 'Consent', body: consent('Patient/p1') })
    expect(consentCache.get(key('p1'))).toBeNull()
    expect(consentCache.get(key('p2'))).toEqual([])
    await forgetConsentWrite({ method: 'DELETE', resourcePath: 'Consent/c1' })
    expect(consentCache.get(key('p2'))).toBeNull()
  })
})

describe('DICOMweb decisions after a consent write', () => {
  it('are asked again, however the Consent changed', async () => {
    const searches: string[] = []
    const deps: DicomAccessDeps = {
      mode: () => 'enforce',
      searchImagingStudies: async (_caller, query) => {
        searches.push(query)
        return { status: 200, studyUids: ['1.2.3.1'] }
      },
      callerIdentity: async () => ({ patientId: 'p1', practitioner: false }),
      refusesNewData: async () => false,
      studyFiled: async () => true,
    }
    const caller = { sub: 'doctor', jti: 'jti-consent-dicom', scope: 'user/ImagingStudy.rs' }
    const read = () => authorizeDicomRead(caller, 'Bearer t', '/studies/1.2.3.1/metadata', '', deps)
    await read()
    await read()
    expect(searches).toHaveLength(1)
    await forgetConsentWrite({ method: 'POST', resourcePath: 'Consent', body: consent('Patient/p1') })
    await read()
    expect(searches).toHaveLength(2)
    await forgetConsentWrite({ method: 'DELETE', resourcePath: 'Consent/c1' })
    await read()
    expect(searches).toHaveLength(3)
  })
})

describe('a shared feed', () => {
  class MemoryFeed implements SharedFeedBackend {
    readonly rows: FeedRow[] = []
    async add(value: string, expiresAt: number): Promise<void> {
      this.rows.push({ id: this.rows.length + 1, value, expiresAt })
    }
    async after(id: number, now: number): Promise<FeedRow[]> {
      return this.rows.filter((row) => row.id > id && row.expiresAt > now)
    }
    dispose(): void {}
  }

  it('applies each row another node published once, however often a sync re-reads it', async () => {
    const shared = new MemoryFeed()
    const applied: string[] = []
    const publisher = new SharedFeed({ label: 'test', shared, syncIntervalMs: 0, apply: () => {} })
    const follower = new SharedFeed({ label: 'test', shared, syncIntervalMs: 0, apply: (row) => applied.push(row.value) })
    await publisher.publish('p1', Date.now() + 60_000)
    await follower.sync()
    await follower.sync()
    await publisher.publish('p2', Date.now() + 60_000)
    await follower.sync()
    expect(applied).toEqual(['p1', 'p2'])
    publisher.dispose()
    follower.dispose()
  })
})
