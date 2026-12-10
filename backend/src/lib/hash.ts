// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createHash, timingSafeEqual } from 'node:crypto'

export function sha256(value: string, encoding: 'hex' | 'base64url' = 'hex'): string {
  return createHash('sha256').update(value, 'utf8').digest(encoding)
}

/** Two hex digests compared in constant time; an empty or malformed one matches nothing. */
export function hexDigestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right)
}

/** Whether a presented secret equals the expected one, in time that depends on neither. */
export function secretsEqual(presented: string, expected: string): boolean {
  return hexDigestsEqual(sha256(presented), sha256(expected))
}
