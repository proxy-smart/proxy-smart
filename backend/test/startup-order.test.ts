// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { prepareStartup } from '../src/init/startup'

describe('prepareStartup', () => {
  it('creates the application database before an extension that queries it registers', async () => {
    let databaseExists = false
    const steps: string[] = []

    await prepareStartup({
      ensureDatabase: async () => { databaseExists = true; steps.push('database') },
      loadExtensions: async () => {
        if (!databaseExists) throw new Error('database "proxy_smart" does not exist')
        steps.push('extensions')
      },
      initializeServer: async () => { steps.push('server') },
    })

    expect(steps).toEqual(['database', 'extensions', 'server'])
  })

  it('stops at the first step that fails', async () => {
    const steps: string[] = []

    const started = prepareStartup({
      ensureDatabase: async () => { steps.push('database') },
      loadExtensions: async () => { throw new Error('not a Proxy Smart extension') },
      initializeServer: async () => { steps.push('server') },
    })

    await expect(started).rejects.toThrow('not a Proxy Smart extension')
    expect(steps).toEqual(['database'])
  })
})
