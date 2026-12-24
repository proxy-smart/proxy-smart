// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { DefaultTheme } from 'vitepress'
import { parseStampedVersion } from '../../scripts/version-format'

export const REPOSITORY = 'https://github.com/proxy-smart/proxy-smart'

export interface DocsRelease {
  label: string
  notes: string
}

export interface DocsTheme extends DefaultTheme.Config {
  release: DocsRelease | null
}

/** The release these docs were built for, null for a build no release stamped. */
export function docsRelease(version: string): DocsRelease | null {
  const parsed = parseStampedVersion(version)
  if (!parsed) return null
  const stage = parsed.stage === 'RELEASE' ? '' : ` ${parsed.stage}`
  return { label: `v${parsed.base}${stage}`, notes: `${REPOSITORY}/releases/tag/v${version}` }
}
