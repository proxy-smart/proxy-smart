// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, afterEach } from 'bun:test'
import { createApp } from '../src/app-factory'
import { TEST_STAGE_ROBOTS } from '../src/web/deployment-stage'

const app = createApp()
const previous = process.env.DEPLOYMENT_STAGE

afterEach(() => {
  if (previous === undefined) delete process.env.DEPLOYMENT_STAGE
  else process.env.DEPLOYMENT_STAGE = previous
})

const robotsOf = async (path: string): Promise<string | null> =>
  (await app.handle(new Request(`http://localhost${path}`, { headers: { Accept: 'application/json' } }))).headers.get('x-robots-tag')

describe('crawler directive', () => {
  it('keeps a test deployment out of search indexes on every response, whatever proxy fronts it', async () => {
    process.env.DEPLOYMENT_STAGE = 'beta'
    for (const path of ['/robots.txt', '/css/base.css', '/no-such-page']) expect({ path, robots: await robotsOf(path) }).toEqual({ path, robots: TEST_STAGE_ROBOTS })
  })

  it('leaves production indexable', async () => {
    process.env.DEPLOYMENT_STAGE = 'production'
    expect(await robotsOf('/css/base.css')).toBeNull()
  })
})
