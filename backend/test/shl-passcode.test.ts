// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { sha256 } from '../src/lib/hash'
import { MAX_PASSCODE_ATTEMPTS, checkPasscode, hashPasscode, verifyPasscode } from '../src/lib/shl/passcode'

describe('SHL passcode hashing', () => {
  it('stores a salted argon2id hash that only the passcode verifies', async () => {
    const first = await hashPasscode('1234')
    const second = await hashPasscode('1234')
    expect(first.startsWith('$argon2id$')).toBe(true)
    expect(first).not.toBe(second)
    expect(await verifyPasscode('1234', first)).toBe(true)
    expect(await verifyPasscode('1235', first)).toBe(false)
  })

  it('still opens links minted with the earlier unsalted SHA-256', async () => {
    const legacy = sha256('1234')
    expect(await verifyPasscode('1234', legacy)).toBe(true)
    expect(await verifyPasscode('0000', legacy)).toBe(false)
  })

  it('treats an unreadable stored hash as a mismatch', async () => {
    expect(await verifyPasscode('1234', 'not-a-hash')).toBe(false)
  })
})

describe('checkPasscode', () => {
  /** Attempts as the session store keeps them: a claim spends one only while some are left. */
  const counter = (start = 0) => {
    let spent = start
    const attempts = {
      claim: async (max: number) => (spent < max ? ++spent : null),
      refund: async () => { spent = Math.max(0, spent - 1) },
    }
    return { attempts, spent: () => spent }
  }

  it('lets a link without a passcode through', async () => {
    expect(await checkPasscode({ passcode: 'x', attempts: counter().attempts })).toEqual({ ok: true })
  })

  it('asks for the passcode without spending an attempt', async () => {
    const c = counter()
    const passcodeHash = await hashPasscode('1234')
    expect(await checkPasscode({ passcodeHash, attempts: c.attempts })).toEqual({ ok: false, status: 401, remainingAttempts: MAX_PASSCODE_ATTEMPTS })
    expect(c.spent()).toBe(0)
  })

  it('counts every wrong passcode and reports the attempts left', async () => {
    const c = counter(3)
    const passcodeHash = await hashPasscode('1234')
    const verdict = await checkPasscode({ passcodeHash, passcodeFailures: 3, passcode: '9999', attempts: c.attempts })
    expect(verdict).toEqual({ ok: false, status: 401, remainingAttempts: MAX_PASSCODE_ATTEMPTS - 4 })
  })

  it('opens with the right passcode and leaves the counter where it was', async () => {
    const c = counter(2)
    const passcodeHash = await hashPasscode('1234')
    expect(await checkPasscode({ passcodeHash, passcodeFailures: 2, passcode: '1234', attempts: c.attempts })).toEqual({ ok: true })
    expect(c.spent()).toBe(2)
  })

  it('retires the link once the attempts are spent, even for the right passcode', async () => {
    const c = counter(MAX_PASSCODE_ATTEMPTS)
    const passcodeHash = await hashPasscode('1234')
    const verdict = await checkPasscode({ passcodeHash, passcodeFailures: MAX_PASSCODE_ATTEMPTS, passcode: '1234', attempts: c.attempts })
    expect(verdict).toEqual({ ok: false, status: 404 })
    expect(c.spent()).toBe(MAX_PASSCODE_ATTEMPTS)
  })

  it('checks no more guesses than the limit when they arrive at once', async () => {
    const c = counter()
    const passcodeHash = await hashPasscode('1234')
    const guesses = Array.from({ length: 3 * MAX_PASSCODE_ATTEMPTS }, (_, i) => String(5000 + i))
    const verdicts = await Promise.all(guesses.map((passcode) => checkPasscode({ passcodeHash, passcodeFailures: 0, passcode, attempts: c.attempts })))
    expect(verdicts.filter((v) => !v.ok && v.status === 401)).toHaveLength(MAX_PASSCODE_ATTEMPTS)
    expect(verdicts.filter((v) => !v.ok && v.status === 404)).toHaveLength(2 * MAX_PASSCODE_ATTEMPTS)
  })
})
