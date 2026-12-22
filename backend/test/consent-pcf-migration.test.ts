// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import type { Consent } from 'fhir/r4'
import { mapToPcf, type ConsentValidator } from '../src/lib/consent/pcf-mapper'
import { migrateStoredConsents } from '../src/lib/consent/pcf-migration'
import { isR4Consent } from '../src/lib/consent/provision-rules'
import { isFhirConsent } from '../src/lib/consent/types'
import { jsonResponse } from './helpers/fake-fetch'
import { SETTINGS, stored, storedGrant, storedShare } from './helpers/consent-stored-fixtures'

const SERVER_URL = 'https://fhir.example/fhir'
const isConsent = (value: unknown): value is Consent => isFhirConsent(value) && isR4Consent(value)

function mapped(old: Consent): Consent {
  const mapping = mapToPcf(old, SETTINGS)
  if (mapping.kind !== 'rewrite') throw new Error(`${old.id} was not mapped`)
  return mapping.consent
}

const alreadyPcf = mapped(stored('seeded', storedGrant.provision))
const broken = stored('broken', storedGrant.provision, { patient: undefined })
const PAGES: Record<string, unknown> = {
  [`${SERVER_URL}/Consent?_count=2`]: {
    resourceType: 'Bundle',
    entry: [{ resource: storedGrant }, { resource: alreadyPcf }],
    link: [{ relation: 'next', url: `${SERVER_URL}?_getpages=abc&_getpagesoffset=2` }],
  },
  [`${SERVER_URL}?_getpages=abc&_getpagesoffset=2`]: { resourceType: 'Bundle', entry: [{ resource: storedShare }, { resource: broken }] },
}

interface Write {
  url: string
  ifMatch: string | null
  body: Consent
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

function server(answer: (write: Write, attempt: number) => Response | undefined = () => undefined): { writes: Write[]; fetch: Fetch } {
  const writes: Write[] = []
  const fetch: Fetch = async (url, init) => {
    if (init?.method === 'PUT') {
      const body: unknown = JSON.parse(String(init.body))
      if (!isConsent(body)) throw new Error('PUT without a Consent')
      const write = { url, ifMatch: new Headers(init.headers).get('If-Match'), body }
      writes.push(write)
      return answer(write, writes.filter((earlier) => earlier.url === url).length) ?? jsonResponse(write.body)
    }
    if (url === `${SERVER_URL}/Consent/grant`) return jsonResponse({ ...storedGrant, meta: { versionId: '4' } })
    return PAGES[url] ? jsonResponse(PAGES[url]) : jsonResponse({ resourceType: 'OperationOutcome' }, 404)
  }
  return { writes, fetch }
}

const rejectsPatientless: ConsentValidator = async (consent) => (consent.patient ? [] : ['Consent.patient: minimum required = 1'])
const run = (apply: boolean, fetch: Fetch) => migrateStoredConsents({
  serverUrl: SERVER_URL, settings: SETTINGS, apply, fetch, headers: async () => ({ Authorization: 'Bearer service' }), validate: rejectsPatientless, pageSize: 2,
})
const conflict = () => jsonResponse({ resourceType: 'OperationOutcome', issue: [{ diagnostics: 'version conflict' }] }, 412)

describe('mapping the Consents stored on a server', () => {
  it('reads every page and writes nothing on a dry run', async () => {
    const { writes, fetch } = server()
    const report = await run(false, fetch)
    expect(report.mappings.map(({ reference, outcome }) => [reference, outcome])).toEqual([
      ['Consent/grant', 'rewrite'],
      ['Consent/seeded', 'current'],
      ['Consent/share', 'rewrite'],
      ['Consent/broken', 'refused'],
    ])
    expect(writes).toEqual([])
  })

  it('with --apply writes each valid mapping in place, against the version it read', async () => {
    const { writes, fetch } = server()
    const report = await run(true, fetch)
    expect(writes.map(({ url, ifMatch }) => [url, ifMatch])).toEqual([
      [`${SERVER_URL}/Consent/grant`, 'W/"3"'],
      [`${SERVER_URL}/Consent/share`, 'W/"3"'],
    ])
    expect(writes.map(({ body }) => body)).toEqual([mapped(storedGrant), mapped(storedShare)])
    expect(report.written).toEqual(['Consent/grant', 'Consent/share'])
  })

  it('reads a Consent changed in the meantime again and retries once', async () => {
    const { writes, fetch } = server((write, attempt) => write.url.endsWith('/Consent/grant') && attempt === 1 ? conflict() : undefined)
    const report = await run(true, fetch)
    expect(writes.filter(({ url }) => url.endsWith('/Consent/grant')).map(({ ifMatch }) => ifMatch)).toEqual(['W/"3"', 'W/"4"'])
    expect(report.written).toEqual(['Consent/grant', 'Consent/share'])
    expect(report.failed).toEqual([])
  })

  it('reports a second conflict and goes on', async () => {
    const { fetch } = server((write) => write.url.endsWith('/Consent/grant') ? conflict() : undefined)
    const report = await run(true, fetch)
    expect(report.failed).toEqual([{ reference: 'Consent/grant', error: 'PUT answered 412: version conflict' }])
    expect(report.written).toEqual(['Consent/share'])
  })
})
