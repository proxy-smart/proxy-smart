// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { MarketplaceMeteringClient, RegisterUsageCommand } from '@aws-sdk/client-marketplace-metering'
import { config } from '../config'

/** The call RegisterUsage needs; the default sends it with the task role in the task's region. */
export type RegisterUsage = (productCode: string) => Promise<unknown>

export interface RegisterUsageOptions {
  send?: RegisterUsage
  /** Attempts when AWS throttles; any other error ends the attempt at once. */
  attempts?: number
  sleep?: (ms: number) => Promise<void>
}

export const meteringClient = (): MarketplaceMeteringClient =>
  new MarketplaceMeteringClient(config.marketplace.region ? { region: config.marketplace.region } : {})

const defaultSend: RegisterUsage = (productCode) =>
  meteringClient().send(new RegisterUsageCommand({ ProductCode: productCode, PublicKeyVersion: 1 }))

const isThrottling = (error: unknown): boolean => error instanceof Error && error.name === 'ThrottlingException'

/**
 * Registers this container with AWS Marketplace metering, once at start, as a paid container
 * product requires. Throttling is retried with backoff; any other failure is thrown, and the
 * caller must then stop, because AWS treats a container that keeps running unregistered as unlicensed.
 */
export async function registerMarketplaceUsage(productCode: string, options: RegisterUsageOptions = {}): Promise<void> {
  const send = options.send ?? defaultSend
  const attempts = options.attempts ?? 5
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  for (let attempt = 1; ; attempt++) {
    try {
      await send(productCode)
      return
    } catch (error) {
      if (!isThrottling(error) || attempt >= attempts) throw error
      await sleep(250 * 2 ** (attempt - 1))
    }
  }
}
