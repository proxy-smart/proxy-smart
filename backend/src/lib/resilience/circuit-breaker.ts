// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit. */
  threshold?: number
  /** How long an open circuit refuses calls before one probe is let through; read on every check. */
  cooldownMs: number | (() => number)
  now?: () => number
}

/** Closed until `threshold` failures in a row, then refuses calls for a cooldown and lets exactly one probe through. */
export class CircuitBreaker {
  private failures = 0
  private openedAt: number | null = null
  private probeStartedAt: number | null = null
  private readonly threshold: number
  private readonly cooldown: () => number
  private readonly now: () => number

  constructor(options: CircuitBreakerOptions) {
    this.threshold = Math.max(1, options.threshold ?? 1)
    const { cooldownMs } = options
    this.cooldown = typeof cooldownMs === 'function' ? cooldownMs : () => cooldownMs
    this.now = options.now ?? Date.now
  }

  get isOpen(): boolean {
    return this.openedAt !== null
  }

  /** Whether a call may go out now; true on an open circuit claims the single probe, so report its outcome. */
  allow(): boolean {
    if (this.openedAt === null) return true
    const now = this.now()
    if (now - this.openedAt < this.cooldown()) return false
    if (this.probeStartedAt !== null && now - this.probeStartedAt < this.cooldown()) return false
    this.probeStartedAt = now
    return true
  }

  succeeded(): void {
    this.failures = 0
    this.openedAt = null
    this.probeStartedAt = null
  }

  failed(): void {
    this.failures += 1
    this.probeStartedAt = null
    if (this.openedAt !== null || this.failures >= this.threshold) this.openedAt = this.now()
  }

  /** Whole seconds until the next probe, at least 1. */
  retryAfterSeconds(): number {
    const remaining = this.openedAt === null ? 0 : this.openedAt + this.cooldown() - this.now()
    return Math.max(1, Math.ceil(remaining / 1000))
  }
}
