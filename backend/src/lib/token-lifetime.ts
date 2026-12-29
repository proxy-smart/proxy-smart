// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { decodeJwt } from 'jose'
import { SHARED_SYNC_INTERVAL_MS } from './cache/pg-expiring-table'
import { isTokenRevoked } from './revoked-tokens'

export interface TokenLifetimeOptions {
  /** Throws once the token no longer authenticates the caller. */
  authenticate: (token: string) => Promise<unknown>
  onEnded: () => void
  recheckMs?: number
}

export interface TokenLifetime {
  /** Memory-only: true, after calling onEnded once, when the token expired or this node knows it revoked. */
  ended: () => boolean
  stop: () => void
}

const MAX_TIMER_MS = 2 ** 31 - 1

function claimsOf(token: string): { expiresAt?: number; jti?: string } {
  try {
    const { exp, jti } = decodeJwt(token)
    return { ...(typeof exp === 'number' && { expiresAt: exp * 1000 }), ...(typeof jti === 'string' && { jti }) }
  } catch {
    return {}
  }
}

/**
 * Ends a channel that outlives the request it was opened with once its token expires, is revoked
 * on any node, or stops authenticating, whether or not the client sends anything.
 */
export function watchTokenLifetime(token: string, { authenticate, onEnded, recheckMs = SHARED_SYNC_INTERVAL_MS }: TokenLifetimeOptions): TokenLifetime {
  const { expiresAt, jti } = claimsOf(token)
  let done = false
  const timers: ReturnType<typeof setTimeout>[] = []
  const stop = () => {
    for (const timer of timers) clearTimeout(timer)
    timers.length = 0
  }
  const end = () => {
    if (done) return
    done = true
    stop()
    onEnded()
  }
  const ended = () => {
    if (!done && ((expiresAt !== undefined && Date.now() >= expiresAt) || isTokenRevoked(jti))) end()
    return done
  }
  if (expiresAt !== undefined) timers.push(setTimeout(end, Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - Date.now()))))
  timers.push(setInterval(() => {
    if (!ended()) authenticate(token).catch(end)
  }, recheckMs))
  return { ended, stop }
}
