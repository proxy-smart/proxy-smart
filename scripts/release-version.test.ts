// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { buildNumber, parseRemoteTags, releaseVersion, type ReleaseInputs } from './release-version'
import { isStage } from './version-format'

const SHA = '37b938656a1c2d3e4f5061728394a5b6c7d8e9f0'
const OTHER = '4c32987ef0000000000000000000000000000000'
const AT = new Date('2026-12-22T00:33:41Z')

function inputs(overrides: Partial<ReleaseInputs> = {}): ReleaseInputs {
  return { stage: 'alpha', packageVersion: '0.9.23', tags: [], sha: SHA, committedAt: AT, ...overrides }
}

describe('releaseVersion', () => {
  it('stamps each stage as base-stage.YYYYMMDDHHmm.sha9', () => {
    expect(releaseVersion(inputs())).toBe('0.9.23-alpha.202612220033.37b938656')
    expect(releaseVersion(inputs({ stage: 'beta' }))).toBe('0.9.23-beta.202612220033.37b938656')
    expect(releaseVersion(inputs({ stage: 'RELEASE' }))).toBe('0.9.23-RELEASE.202612220033.37b938656')
  })

  it('takes the build number from the commit time in UTC', () => {
    const committedAt = new Date('2027-01-05T23:04:59-08:00')
    expect(releaseVersion(inputs({ committedAt }))).toBe('0.9.23-alpha.202701060704.37b938656')
  })

  it('accepts an upper-case sha and keeps nine characters', () => {
    expect(releaseVersion(inputs({ sha: SHA.toUpperCase() }))).toBe('0.9.23-alpha.202612220033.37b938656')
  })

  it('reads only the base of a stamped package version', () => {
    expect(releaseVersion(inputs({ packageVersion: '0.9.23-alpha.202612212241.ab0ba890a' }))).toBe('0.9.23-alpha.202612220033.37b938656')
  })

  it('moves past the latest production release with a patch bump', () => {
    const tags = [
      { name: 'v0.9.23-RELEASE.202612221200.4c32987ef', commit: OTHER },
      { name: 'v0.9.9-RELEASE.202612131700.dfa86a389', commit: OTHER },
      { name: 'v0.9.30-alpha.202612221300.aaaaaaaaa', commit: OTHER },
    ]
    expect(releaseVersion(inputs({ tags }))).toBe('0.9.24-alpha.202612220033.37b938656')
  })

  it('keeps a base set ahead of the latest release by hand', () => {
    const tags = [{ name: 'v0.9.23-RELEASE.202612221200.4c32987ef', commit: OTHER }]
    expect(releaseVersion(inputs({ packageVersion: '0.10.0', tags }))).toBe('0.10.0-alpha.202612220033.37b938656')
  })

  it('ignores a production release of the commit itself', () => {
    const tags = [{ name: 'v0.9.23-RELEASE.202612220033.37b938656', commit: SHA }]
    expect(releaseVersion(inputs({ stage: 'RELEASE', tags }))).toBe('0.9.23-RELEASE.202612220033.37b938656')
  })

  it('returns the version the commit already carries for its stage', () => {
    const tags = [
      { name: 'v0.9.23-beta.202612220033.37b938656', commit: SHA },
      { name: 'v0.9.23-RELEASE.202612230900.4c32987ef', commit: OTHER },
    ]
    expect(releaseVersion(inputs({ stage: 'beta', tags }))).toBe('0.9.23-beta.202612220033.37b938656')
    expect(releaseVersion(inputs({ stage: 'alpha', tags }))).toBe('0.9.24-alpha.202612220033.37b938656')
  })

  it('refuses something that is not a commit sha', () => {
    expect(() => releaseVersion(inputs({ sha: 'main' }))).toThrow('not a commit sha')
    expect(() => releaseVersion(inputs({ sha: '37b9386' }))).toThrow('not a commit sha')
  })
})

describe('buildNumber', () => {
  it('pads every field', () => {
    expect(buildNumber(new Date('2027-03-04T05:06:07Z'))).toBe('202703040506')
  })
})

describe('isStage', () => {
  it('knows the three stages, case included', () => {
    expect(['alpha', 'beta', 'RELEASE', 'release', 'production'].map(isStage)).toEqual([true, true, true, false, false])
  })
})

describe('parseRemoteTags', () => {
  it('resolves an annotated tag to its commit', () => {
    const output = [
      `${OTHER}\trefs/tags/v0.9.22-RELEASE.202612212117.4c32987ef`,
      `aaaa\trefs/tags/v1.0.0-RELEASE.202701010000.bbbbbbbbb`,
      `${SHA}\trefs/tags/v1.0.0-RELEASE.202701010000.bbbbbbbbb^{}`,
      '',
    ].join('\n')
    expect(parseRemoteTags(output)).toEqual([
      { name: 'v0.9.22-RELEASE.202612212117.4c32987ef', commit: OTHER },
      { name: 'v1.0.0-RELEASE.202701010000.bbbbbbbbb', commit: SHA },
    ])
  })
})
