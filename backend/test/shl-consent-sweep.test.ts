// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import * as serviceAccount from '../src/lib/service-account'
import { shlSessionStore, type ShlSession } from '../src/lib/shl/session-store'
import { sweepShareConsents } from '../src/lib/consent/shl-consent'
import { useSuiteEnv } from './helpers/test-env'

useSuiteEnv({ FHIR_UPSTREAM_TIMEOUT_MS: '300' })

let mode: 'hang' | 'fail' = 'hang'
const posts: string[] = []
const fhir = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) => {
    posts.push(new URLSearchParams(request.headers.get('if-none-exist') ?? '').get('identifier')?.split('|').pop() ?? '')
    if (mode === 'hang') return new Promise<Response>(() => {})
    return new Response('down', { status: 503 })
  },
})
afterAll(() => fhir.stop(true))

function session(id: string): { id: string; session: ShlSession } {
  return {
    id,
    session: {
      shl: { url: `https://example.test/shl/${id}`, key: 'k', label: 'Share' },
      jwe: 'jwe',
      sessionToken: `tok-${id}`,
      patientId: 'patient-1',
      fhirServerUrl: `http://127.0.0.1:${fhir.port}/fhir`,
      expiresAt: Date.now() + 3_600_000,
      verifiedOnly: false,
      accessCount: 0,
    },
  }
}

spyOn(serviceAccount, 'serviceAccountFhirHeaders').mockImplementation(async () => ({ Authorization: 'Bearer service' }))
const pending = spyOn(shlSessionStore, 'listUnmirroredActive')
spyOn(shlSessionStore, 'markConsentMirrored').mockImplementation(async () => {})

describe('SHL Consent reconciliation sweep', () => {
  it.serial('skips a tick while the previous sweep is still running', async () => {
    mode = 'hang'
    posts.length = 0
    pending.mockImplementation(async () => [session('a')])

    const first = sweepShareConsents()
    while (posts.length === 0) await Bun.sleep(5)
    await sweepShareConsents()
    expect(posts).toHaveLength(1)

    await first
    expect(posts).toHaveLength(1)
  })

  it.serial('writes each pending share once per sweep', async () => {
    mode = 'fail'
    posts.length = 0
    pending.mockImplementation(async () => [session('b'), session('c')])

    await sweepShareConsents()
    expect(posts.sort()).toEqual(['b', 'c'])
  })
})
