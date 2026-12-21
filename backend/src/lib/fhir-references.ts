// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from './type-guards'

const REFERENCE_DEPTH = 4

/** A FHIR element that may repeat, as a list. */
export function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined ? [] : [value]
}

/** Every `reference` string in an element and the elements nested inside it, a few levels deep. */
export function collectReferences(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > REFERENCE_DEPTH) return out
  for (const item of asArray(value)) {
    if (!isRecord(item)) continue
    if (typeof item.reference === 'string') out.push(item.reference)
    for (const nested of Object.values(item)) collectReferences(nested, out, depth + 1)
  }
  return out
}
