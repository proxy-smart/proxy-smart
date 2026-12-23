// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createSign } from 'crypto'
import { isRecord, parseJson } from '@proxy-smart/guards'

export const b64url = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

export function decodePart(token: string, index: 0 | 1): Record<string, unknown> {
  const parsed = parseJson(Buffer.from(token.split('.')[index] ?? '', 'base64url').toString('utf8'))
  if (!isRecord(parsed)) throw new Error('token part is not a JSON object')
  return parsed
}

export function rs256(header: Record<string, unknown>, payload: Record<string, unknown>, privateKeyPem: string): string {
  const input = `${b64url(header)}.${b64url(payload)}`
  return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKeyPem).toString('base64url')}`
}
