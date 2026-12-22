// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, test, expect } from 'bun:test'
import { buildVersion } from '../src/lib/build-version'

const SHA = '37b938656a1c2d3e4f5061728394a5b6c7d8e9f0'
const STAMPED = '0.9.23-beta.202612220033.37b938656'

describe('buildVersion', () => {
  test('reports the release version the image was built as', () => {
    expect(buildVersion('0.9.23', { BUILD_VERSION: STAMPED })).toBe(STAMPED)
  })

  test('falls back to package.json without a release version', () => {
    expect(buildVersion('0.9.23', {})).toBe('0.9.23')
    expect(buildVersion('0.9.23', { BUILD_VERSION: '  ' })).toBe('0.9.23')
    expect(buildVersion('0.9.23', { BUILD_VERSION: 'latest' })).toBe('0.9.23')
  })

  test('appends the build commit as build metadata', () => {
    expect(buildVersion('0.9.23', { BUILD_VERSION: STAMPED, BUILD_SHA: SHA })).toBe(`${STAMPED}+${SHA}`)
    expect(buildVersion('0.9.23', { GITHUB_SHA: SHA.toUpperCase() })).toBe(`0.9.23+${SHA}`)
  })

  test('ignores a commit that is not hex or one the version already names', () => {
    expect(buildVersion('0.9.23', { BUILD_SHA: 'main' })).toBe('0.9.23')
    expect(buildVersion(STAMPED, { BUILD_SHA: '37b938656' })).toBe(STAMPED)
  })
})
