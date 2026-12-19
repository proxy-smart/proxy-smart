// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { meteringClient, registerMarketplaceUsage } from '../src/lib/marketplace-metering'
import { useTestEnv } from './helpers/test-env'

function named(name: string): Error {
  const error = new Error(name)
  error.name = name
  return error
}

const noSleep = async () => undefined

describe('registerMarketplaceUsage', () => {
  it.serial('registers once with the product code', async () => {
    const calls: string[] = []
    await registerMarketplaceUsage('prod-abc123', { send: async (code) => { calls.push(code) }, sleep: noSleep })
    expect(calls).toEqual(['prod-abc123'])
  })

  it.serial('retries throttling with growing waits, then succeeds', async () => {
    let tries = 0
    const waits: number[] = []
    await registerMarketplaceUsage('prod-abc123', {
      send: async () => { if (++tries < 3) throw named('ThrottlingException') },
      sleep: async (ms) => { waits.push(ms) },
      random: () => 0.5,
    })
    expect(tries).toBe(3)
    expect(waits).toEqual([125, 250])
  })

  it.serial('gives up after the last attempt while still throttled', async () => {
    let tries = 0
    const failing = registerMarketplaceUsage('prod-abc123', {
      send: async () => { tries++; throw named('ThrottlingException') },
      attempts: 3,
      sleep: noSleep,
    })
    expect(failing).rejects.toThrow('ThrottlingException')
    await failing.catch(() => undefined)
    expect(tries).toBe(3)
  })

  it.serial('throws any other failure at once, which must stop the container', async () => {
    for (const name of ['CustomerNotEntitledException', 'InvalidRegionException', 'InvalidProductCodeException', 'AccessDeniedException']) {
      let tries = 0
      const failing = registerMarketplaceUsage('prod-abc123', { send: async () => { tries++; throw named(name) }, sleep: noSleep })
      expect(failing).rejects.toThrow(name)
      await failing.catch(() => undefined)
      expect(tries).toBe(1)
    }
  })
})

describe('meteringClient', () => {
  useTestEnv({ AWS_REGION: 'eu-central-1' })
  it.serial('calls metering in AWS_REGION', async () => {
    expect(await meteringClient().config.region()).toBe('eu-central-1')
  })
})
