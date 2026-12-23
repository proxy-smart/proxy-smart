// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from './type-guards'

const REFERENCE_DEPTH = 4

/** A FHIR element that may repeat, as a list. */
export function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined ? [] : [value]
}

/** Every `reference` string in an element and the elements nested inside it, a few levels deep unless told otherwise. */
export function collectReferences(value: unknown, levels: number = REFERENCE_DEPTH): string[] {
  if (levels < 0) return []
  return asArray(value).filter(isRecord).flatMap((item) => [
    ...(typeof item.reference === 'string' ? [item.reference] : []),
    ...Object.values(item).flatMap((nested) => collectReferences(nested, levels - 1)),
  ])
}
