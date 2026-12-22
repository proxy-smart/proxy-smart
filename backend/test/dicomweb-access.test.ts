// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * DICOMweb requests are authorized through the caller's access to the FHIR ImagingStudy, so the
 * same scope, compartment and consent decisions govern the images as the records.
 */

import { describe, it, expect, beforeEach } from 'bun:test'
import { parseTokenScopes } from '@proxy-smart/auth'
import { resolveScopeGrant } from '../src/lib/smart-scope-grants'
import {
  authorizeDicomRead,
  authorizeDicomStore,
  clearDicomAccessCache,
  dicomwebPathRefusal,
  inspectDicomStore,
  type DicomAccessDeps,
} from '../src/lib/dicomweb-access'
import { attributeFilters } from '../src/lib/dicom-attributes'
import { STOW_CONTENT_TYPE, dicomInstance, stowBody } from './helpers/dicom-instance'

const OWN = '1.2.3.1'
const OTHER = '1.2.3.2'
const MEMBER = { sub: 'member', jti: 'jti-member', scope: 'openid patient/ImagingStudy.rs', exp: Math.floor(Date.now() / 1000) + 300 }
const UPLOADER = { ...MEMBER, jti: 'jti-uploader', scope: 'openid patient/ImagingStudy.crs' }

function deps(visible: string[], overrides: Partial<DicomAccessDeps> = {}): DicomAccessDeps & { searches: string[] } {
  const searches: string[] = []
  return {
    searches,
    mode: () => 'enforce',
    searchImagingStudies: async (_auth, query) => {
      searches.push(query)
      const uid = new URLSearchParams(query).get('identifier')?.replace('urn:oid:', '')
      return { status: 200, studyUids: uid ? visible.filter((v) => v === uid) : visible }
    },
    callerIdentity: async () => ({ patientId: 'own-patient', practitioner: false }),
    refusesNewData: async () => false,
    studyFiled: async () => false,
    ...overrides,
  }
}

/** FHIR answers the ImagingStudy search as its scope enforcement does: 403 unless the caller's scopes grant it. */
function fhirScoped(visible: string[], overrides: Partial<DicomAccessDeps> = {}): DicomAccessDeps & { searches: string[] } {
  const d = deps(visible, overrides)
  const search = d.searchImagingStudies
  return {
    ...d,
    searchImagingStudies: async (auth, query) => {
      if (resolveScopeGrant(parseTokenScopes(auth.tokenPayload), 'ImagingStudy', 'GET', `ImagingStudy?${query}`).kind === 'none') {
        d.searches.push(query)
        return { status: 403, studyUids: [] }
      }
      return search(auth, query)
    },
  }
}

describe('DICOMweb reads', () => {
  beforeEach(clearDicomAccessCache)

  it('serves a study the caller can read as an ImagingStudy', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', `/studies/${OWN}/series/9.9/instances`, '', deps([OWN]))
    expect(decision).toEqual({ allowed: true })
  })

  it('refuses a study the caller cannot read', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', `/studies/${OTHER}/series/9.9/instances/8.8/frames/1`, '', deps([OWN]))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.status).toBe(403)
  })

  it('asks FHIR once per token and study, however many frames follow', async () => {
    const d = deps([OWN])
    for (let frame = 1; frame <= 5; frame++) {
      await authorizeDicomRead(MEMBER, 'Bearer t', `/studies/${OWN}/series/9.9/instances/8.8/frames/${frame}`, '', d)
    }
    expect(d.searches).toHaveLength(1)
  })

  it('narrows a study search to the studies the caller can read', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', '/studies', '?includefield=00081030', deps([OWN, '1.2.3.3']))
    expect(decision.allowed).toBe(true)
    if (decision.allowed) {
      const params = new URLSearchParams(decision.rewrittenQuery)
      expect(params.get('includefield')).toBe('00081030')
      expect(params.get('StudyInstanceUID')?.split(',').sort()).toEqual([OWN, '1.2.3.3'].sort())
    }
  })

  it('keeps a study filter within what the caller can read, never widening it', async () => {
    const narrowed = await authorizeDicomRead(MEMBER, 'Bearer t', '/studies', `?StudyInstanceUID=${OWN},${OTHER}`, deps([OWN]))
    if (narrowed.allowed) expect(new URLSearchParams(narrowed.rewrittenQuery).get('StudyInstanceUID')).toBe(OWN)
    const unreadable = await authorizeDicomRead(MEMBER, 'Bearer t', '/studies', `?StudyInstanceUID=${OTHER}`, deps([OWN]))
    expect(unreadable).toEqual({ allowed: true, emptyResult: true })
  })

  it('narrows a study search whatever spelling or wildcard its study filters use', async () => {
    const spellings = ['0020000D', '0020000d', '0020,000D', '(0020,000D)', 'studyinstanceuid', 'StudyInstanceUID']
    for (const name of spellings) {
      for (const query of [`?${name}=${OTHER}`, `?StudyInstanceUID=${OWN}&${name}=${OTHER}`, `?${name}=1.2.3.*`, `?${name}=${OWN}%5C${OTHER}`]) {
        const decision = await authorizeDicomRead(MEMBER, 'Bearer t', '/studies', query, deps([OWN]))
        if (!decision.allowed || decision.emptyResult) continue
        const params = new URLSearchParams(decision.rewrittenQuery)
        expect(attributeFilters(params, 'StudyInstanceUID'), query).toEqual([[OWN]])
        expect([...params.keys()].filter((key) => key !== 'StudyInstanceUID'), query).toEqual([])
      }
    }
  })

  it('drops study filters from a search below a study the caller can read', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', `/studies/${OWN}/series`, `?0020000D=${OTHER}&Modality=CT`, deps([OWN]))
    expect(decision).toEqual({ allowed: true, rewrittenQuery: '?Modality=CT' })
  })

  it('answers a study search with nothing when the caller can read no study', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', '/studies', '', deps([]))
    expect(decision).toEqual({ allowed: true, emptyResult: true })
  })

  it('refuses searches below study level that name no study', async () => {
    expect((await authorizeDicomRead(MEMBER, 'Bearer t', '/series', '?Modality=CT', deps([OWN]))).allowed).toBe(false)
    expect((await authorizeDicomRead(MEMBER, 'Bearer t', '/instances', '', deps([OWN]))).allowed).toBe(false)
  })


  it('logs instead of refusing in audit-only mode', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', `/studies/${OTHER}`, '', deps([OWN], { mode: () => 'audit-only' }))
    expect(decision).toEqual({ allowed: true })
  })
})

describe('DICOMweb reads with system-level grants', () => {
  beforeEach(clearDicomAccessCache)

  const system = (scope: string) => ({ sub: 'svc', jti: `jti-${scope}`, scope, exp: Math.floor(Date.now() / 1000) + 300 })

  it('refuses study retrieval to a system grant without ImagingStudy read', async () => {
    const caller = system('system/Observation.rs')
    for (const subPath of [`/studies/${OWN}`, `/studies/${OWN}/series/9.9/instances/8.8/frames/1`, `/studies/${OWN}/thumbnail`]) {
      expect(await authorizeDicomRead(caller, 'Bearer t', subPath, '', fhirScoped([OWN]))).toMatchObject({ allowed: false, status: 403 })
    }
  })

  it('gives a system grant without ImagingStudy read no studies on a study search', async () => {
    const caller = system('system/Observation.rs')
    const decision = await authorizeDicomRead(caller, 'Bearer t', '/studies', '', fhirScoped([OWN, OTHER]))
    expect(decision.allowed).toBe(false)
  })

  for (const scope of ['system/ImagingStudy.rs', 'system/*.rs', 'system/ImagingStudy.read']) {
    it(`serves ${scope} the studies the FHIR proxy lets it read, and only those`, async () => {
      const caller = system(scope)
      const d = fhirScoped([OWN])
      expect(await authorizeDicomRead(caller, 'Bearer t', `/studies/${OWN}/series/9.9/instances/8.8/frames/1`, '', d)).toEqual({ allowed: true })
      expect(await authorizeDicomRead(caller, 'Bearer t', `/studies/${OTHER}/metadata`, '', d)).toMatchObject({ allowed: false, status: 403 })
      const search = await authorizeDicomRead(caller, 'Bearer t', '/studies', `?StudyInstanceUID=${OWN},${OTHER}`, d)
      expect(search.allowed && new URLSearchParams(search.rewrittenQuery).get('StudyInstanceUID')).toBe(OWN)
    })
  }

  it('decides user grants through the FHIR proxy as before', async () => {
    const user = { sub: 'doc', jti: 'jti-doc', scope: 'openid fhirUser user/*.rs', exp: Math.floor(Date.now() / 1000) + 300 }
    const d = fhirScoped([OWN])
    expect(await authorizeDicomRead(user, 'Bearer t', `/studies/${OWN}`, '', d)).toEqual({ allowed: true })
    expect((await authorizeDicomRead(user, 'Bearer t', `/studies/${OTHER}`, '', d)).allowed).toBe(false)
  })
})

describe('ImagingStudy permissions on DICOMweb', () => {
  beforeEach(clearDicomAccessCache)

  const caller = (scope: string) => ({ sub: 'u', jti: `jti-${scope}`, scope, exp: Math.floor(Date.now() / 1000) + 300 })
  const read = (scope: string, subPath: string, d = fhirScoped([OWN])) => authorizeDicomRead(caller(scope), 'Bearer t', subPath, '', d)
  const RETRIEVALS = [`/studies/${OWN}`, `/studies/${OWN}/metadata`, `/studies/${OWN}/series/9.9`, `/studies/${OWN}/series/9.9/instances/8.8/frames/1`]
  const SEARCHES = ['/studies', `/studies/${OWN}/series`, `/studies/${OWN}/series/9.9/instances`]

  for (const context of ['patient', 'user', 'system']) {
    it(`lets ${context}/ImagingStudy.r retrieve and not search`, async () => {
      for (const path of RETRIEVALS) expect(await read(`${context}/ImagingStudy.r`, path)).toEqual({ allowed: true })
      for (const path of SEARCHES) expect(await read(`${context}/ImagingStudy.r`, path)).toMatchObject({ allowed: false, status: 403 })
    })

    it(`lets ${context}/ImagingStudy.s search and not retrieve`, async () => {
      for (const path of SEARCHES) expect(await read(`${context}/ImagingStudy.s`, path)).toMatchObject({ allowed: true })
      for (const path of RETRIEVALS) expect(await read(`${context}/ImagingStudy.s`, path)).toMatchObject({ allowed: false, status: 403 })
    })
  }

  it('lets every scope covering both do both', async () => {
    for (const scope of ['patient/ImagingStudy.rs', 'patient/ImagingStudy.read', 'user/*.rs', 'system/*.read', 'patient/*.cruds', 'user/*.*']) {
      for (const path of [...RETRIEVALS, ...SEARCHES]) expect(await read(scope, path)).toMatchObject({ allowed: true })
    }
  })

  it('looks a study up for retrieval under the read scopes alone, constraints included', async () => {
    const seen: string[][] = []
    const d = deps([OWN], {
      searchImagingStudies: async (auth) => {
        seen.push([...parseTokenScopes(auth.tokenPayload)])
        return { status: 200, studyUids: [OWN] }
      },
    })
    await read('openid launch/patient patient/*.s patient/Patient.rs patient/ImagingStudy.r?modality=CT user/*.read', RETRIEVALS[0], d)
    expect(seen).toEqual([['openid', 'launch/patient', 'patient/Patient.rs', 'patient/ImagingStudy.rs?modality=CT', 'user/ImagingStudy.rs']])
  })
})

describe('DICOMweb reads when the ImagingStudy lookup fails or lags', () => {
  beforeEach(clearDicomAccessCache)

  const thumbnail = `/studies/${OWN}/thumbnail`

  it('answers a failed lookup as unverifiable, not as a refusal', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', thumbnail, '', deps([OWN], {
      searchImagingStudies: async () => ({ status: 504, studyUids: [] }),
    }))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.status).toBe(502)
  })

  it('does not remember a failed lookup, so the next request asks again', async () => {
    let calls = 0
    const flaky = deps([OWN], {
      searchImagingStudies: async () => {
        calls += 1
        if (calls === 1) throw new Error('socket hang up')
        return { status: 200, studyUids: [OWN] }
      },
    })
    expect((await authorizeDicomRead(MEMBER, 'Bearer t', thumbnail, '', flaky)).allowed).toBe(false)
    expect(await authorizeDicomRead(MEMBER, 'Bearer t', thumbnail, '', flaky)).toEqual({ allowed: true })
  })

  it('serves a just-uploaded study once its ImagingStudy appears, without a five-minute refusal', async () => {
    // The thumbnails of a fresh upload are asked for before FHIR has its ImagingStudy.
    const visible: string[] = []
    const d = deps(visible)
    expect((await authorizeDicomRead(MEMBER, 'Bearer t', thumbnail, '', d)).allowed).toBe(false)

    visible.push(OWN)
    const realNow = Date.now
    Date.now = () => realNow() + 31_000
    try {
      expect(await authorizeDicomRead(MEMBER, 'Bearer t', thumbnail, '', d)).toEqual({ allowed: true })
    } finally {
      Date.now = realNow
    }
  })

  it('still refuses on the merits when FHIR refuses the caller', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', thumbnail, '', deps([OWN], {
      searchImagingStudies: async () => ({ status: 403, studyUids: [] }),
    }))
    if (!decision.allowed) expect(decision.status).toBe(403)
    expect(decision.allowed).toBe(false)
  })

  it('answers a failed study search as unverifiable rather than refusing it', async () => {
    const decision = await authorizeDicomRead(MEMBER, 'Bearer t', '/studies', `?StudyInstanceUID=${OWN}`, deps([OWN], {
      searchImagingStudies: async () => ({ status: 500, studyUids: [] }),
    }))
    if (!decision.allowed) expect(decision.status).toBe(502)
    expect(decision.allowed).toBe(false)
  })
})

describe('DICOMweb stores', () => {
  beforeEach(clearDicomAccessCache)

  it('lets a member with their own record and a grant to create ImagingStudies upload a new study', async () => {
    expect(await authorizeDicomStore(UPLOADER, 'Bearer t', '/studies', deps([]))).toEqual({ allowed: true })
  })

  it('refuses an upload under a grant that cannot create ImagingStudies, whatever the token\'s context', async () => {
    for (const scope of ['openid patient/ImagingStudy.rs', 'openid user/*.read', 'openid patient/ImagingStudy.c?status=available']) {
      expect(await authorizeDicomStore({ ...MEMBER, scope }, 'Bearer t', '/studies', deps([]))).toMatchObject({ allowed: false, status: 403 })
    }
  })

  async function stored(subPath: string, instances: Uint8Array[], filed: boolean | null) {
    const d = deps([OWN], { studyFiled: async () => filed })
    const inspected = inspectDicomStore(UPLOADER, 'Bearer t', subPath, { body: new Blob([stowBody(instances)]).stream(), contentType: STOW_CONTENT_TYPE }, d)
    await new Response(inspected.body).arrayBuffer().catch(() => null)
    return inspected.refusal()
  }

  it('stores instances of studies the caller can find, and of new studies no ImagingStudy names', async () => {
    expect(await stored('/studies', [dicomInstance({ studyUid: OWN })], true)).toBeNull()
    expect(await stored('/studies', [dicomInstance({ studyUid: '1.2.3.9' })], false)).toBeNull()
    expect(await stored(`/studies/${OWN}`, [dicomInstance({ studyUid: OWN })], true)).toBeNull()
  })

  it('refuses instances of a study the caller cannot read, of another study than the path, and when filing cannot be checked', async () => {
    expect(await stored('/studies', [dicomInstance({ studyUid: OWN }), dicomInstance({ studyUid: OTHER })], true)).toMatchObject({ status: 403 })
    expect(await stored(`/studies/${OWN}`, [dicomInstance({ studyUid: '1.2.3.9' })], false)).toMatchObject({ status: 403 })
    expect(await stored('/studies', [dicomInstance({ studyUid: OTHER })], null)).toMatchObject({ status: 502 })
  })

  it('refuses an upload from an account with no record of its own', async () => {
    const d = deps([], { callerIdentity: async () => ({ patientId: null, practitioner: false }) })
    expect((await authorizeDicomStore(UPLOADER, 'Bearer t', '/studies', d)).allowed).toBe(false)
  })

  it('refuses an upload into a record its patient closed, and one it cannot check', async () => {
    const closed = await authorizeDicomStore(UPLOADER, 'Bearer t', '/studies', deps([], { refusesNewData: async () => true }))
    expect(closed).toMatchObject({ allowed: false, status: 403, error: 'record_closed' })
    const unknown = await authorizeDicomStore(UPLOADER, 'Bearer t', '/studies', deps([], { refusesNewData: async () => null }))
    expect(unknown).toMatchObject({ allowed: false, status: 502 })
  })

  it('refuses adding to an existing study the caller cannot read', async () => {
    expect((await authorizeDicomStore(UPLOADER, 'Bearer t', `/studies/${OTHER}`, deps([OWN]))).allowed).toBe(false)
    expect(await authorizeDicomStore(UPLOADER, 'Bearer t', `/studies/${OWN}`, deps([OWN]))).toEqual({ allowed: true })
  })
})

describe('DICOMweb stores with system-level grants', () => {
  beforeEach(clearDicomAccessCache)

  const noRecord = { callerIdentity: async () => ({ patientId: null, practitioner: false }) }

  it('refuses a store from a system grant that cannot create ImagingStudies', async () => {
    for (const scope of ['system/Observation.cruds', 'system/ImagingStudy.rs', 'system/*.rs']) {
      const caller = { sub: 'svc', jti: `jti-${scope}`, scope }
      expect(await authorizeDicomStore(caller, 'Bearer t', '/studies', fhirScoped([OWN], noRecord))).toMatchObject({ allowed: false, status: 403 })
    }
  })

  it('lets a system grant that creates ImagingStudies store a new study without a record of its own', async () => {
    for (const scope of ['system/ImagingStudy.crs', 'system/*.cruds', 'system/*.write']) {
      const caller = { sub: 'svc', jti: `jti-${scope}`, scope }
      expect(await authorizeDicomStore(caller, 'Bearer t', '/studies', fhirScoped([], noRecord))).toEqual({ allowed: true })
    }
  })

  it('keeps a system store into an existing study within the studies it can read', async () => {
    const caller = { sub: 'svc', jti: 'jti-svc-store', scope: 'system/ImagingStudy.crs' }
    const d = fhirScoped([OWN], noRecord)
    expect(await authorizeDicomStore(caller, 'Bearer t', `/studies/${OWN}`, d)).toEqual({ allowed: true })
    expect((await authorizeDicomStore(caller, 'Bearer t', `/studies/${OTHER}`, d)).allowed).toBe(false)
  })
})

describe('DICOMweb paths sent to the PACS', () => {
  beforeEach(clearDicomAccessCache)
  const SYSTEM = { sub: 'svc', jti: 'jti-svc', scope: 'system/*.rs' }

  it('refuses encoded separators and dot segments inside a readable study, whatever the grant', async () => {
    for (const subPath of [
      `/studies/${OWN}/..%2f..%2f..%2fpatients`,
      `/studies/${OWN}/series/%2e%2e%2f%2e%2e%2fsystem`,
      `/studies/${OWN}/..%5csystem`,
      `/studies/${OWN}/series/9.9/instances/8.8/bulkdata/..`,
    ]) {
      expect(await authorizeDicomRead(MEMBER, 'Bearer t', subPath, '', deps([OWN]))).toMatchObject({ allowed: false, status: 400 })
      expect(await authorizeDicomRead(SYSTEM, 'Bearer t', subPath, '', deps([OWN]))).toMatchObject({ allowed: false, status: 400 })
    }
  })

  it('keeps the DICOMweb resource shapes viewers use', async () => {
    for (const subPath of [
      '/studies/',
      `/studies/${OWN}/series/9.9/instances/8.8/frames/1,2,3`,
      `/studies/${OWN}/series/9.9/instances/8.8/bulkdata/7fe00010`,
      `/studies/${OWN}/series/9.9/rendered`,
    ]) {
      expect(dicomwebPathRefusal(subPath, 'GET')).toBeNull()
    }
  })

  it('stores only at studies or one study', async () => {
    expect(await authorizeDicomStore(MEMBER, 'Bearer t', '/servers/remote/stow', deps([]))).toMatchObject({ allowed: false, status: 400 })
    expect(await authorizeDicomStore(SYSTEM, 'Bearer t', `/studies/${OWN}/series`, deps([OWN]))).toMatchObject({ allowed: false, status: 400 })
    expect(await authorizeDicomStore(MEMBER, 'Bearer t', '/..%2ftools%2fbulk-delete', deps([]))).toMatchObject({ allowed: false, status: 400 })
    expect(dicomwebPathRefusal(`/studies/${OWN}`, 'POST')).toBeNull()
  })
})
