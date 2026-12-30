// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from './type-guards'

/** The most results a page asks an upstream for: Amazon HealthLake answers 400 above 100. */
export const UPSTREAM_PAGE_SIZE = 100

/** Resources of an upstream searchset that pass `guard`; anything not a Bundle yields none. */
export function bundleResources<T>(bundle: unknown, guard: (value: unknown) => value is T): T[] {
  if (!isRecord(bundle) || !Array.isArray(bundle.entry)) return []
  return bundle.entry.flatMap((entry: unknown) => (isRecord(entry) && guard(entry.resource) ? [entry.resource] : []))
}

/** The Bundle's `next` page when it stays on `serverUrl`, so paging never follows a link to another host. */
export function nextPageUrl(bundle: unknown, serverUrl: string): string | null {
  const links: unknown[] = isRecord(bundle) && Array.isArray(bundle.link) ? bundle.link : []
  const next = links.find((link) => isRecord(link) && link.relation === 'next')
  return isRecord(next) && typeof next.url === 'string' && next.url.startsWith(serverUrl) ? next.url : null
}
