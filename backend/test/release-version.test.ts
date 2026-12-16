// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const check = join(import.meta.dir, '../../.github/scripts/check-release-version.sh').replace(/\\/g, '/')
const TIMEOUT = 60_000

let root: string

function bash(cwd: string, body: string) {
  const result = Bun.spawnSync(['bash', '-c', `set -euo pipefail\n${body}`], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.org',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.org',
    },
  })
  return { code: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString() }
}

const checkAt = (commit: string, version: string) => bash(join(root, 'work'), `git checkout -q --detach ${commit}\nbash '${check}' ${version}`)
const commitOf = (ref: string) => bash(join(root, 'work'), `git rev-parse '${ref}^{commit}'`).stdout

describe('check-release-version', () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'release-version-'))
    const setup = bash(root, `
      git init -q --bare origin.git
      git init -q work
      cd work
      git remote add origin ../origin.git
      for name in merged stamped later; do
        git commit -q --allow-empty -m "$name"
        git branch "$name"
      done
      git tag v1.2.9-beta.202601010900.aaaaaaa merged
      git tag v1.2.10-beta.202601011000.bbbbbbb stamped
      git tag -a -m annotated v1.2.10-alpha.202601011000.bbbbbbb stamped
      git tag v1.3.0-alpha.202601021000.ccccccc later
      git push -q origin --tags
    `)
    if (setup.code !== 0) throw new Error(setup.stderr)
  }, TIMEOUT)

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('leaves a version nobody released to the caller', () => {
    expect(checkAt('later', '1.2.10-beta.202601011100.ddddddd')).toMatchObject({ code: 0, stdout: '' })
    expect(checkAt('later', '1.2.10-RELEASE.202601011000.bbbbbbb')).toMatchObject({ code: 0, stdout: '' })
  }, TIMEOUT)

  it('resumes a release from the released commit or the commit it was stamped on', () => {
    const released = commitOf('stamped')
    expect(checkAt('stamped', '1.2.10-beta.202601011000.bbbbbbb')).toMatchObject({ code: 0, stdout: released })
    expect(checkAt('merged', '1.2.10-beta.202601011000.bbbbbbb')).toMatchObject({ code: 0, stdout: released })
  }, TIMEOUT)

  it('refuses to release other code under a released version', () => {
    expect(checkAt('later', '1.2.10-beta.202601011000.bbbbbbb')).toMatchObject({ code: 1, stdout: '' })
  }, TIMEOUT)

  it('refuses a run that a newer release of the same stage has overtaken', () => {
    expect(checkAt('merged', '1.2.9-beta.202601010900.aaaaaaa')).toMatchObject({ code: 1, stdout: '' })
    expect(checkAt('later', '1.2.10-beta.202601010930.eeeeeee')).toMatchObject({ code: 1, stdout: '' })
    expect(checkAt('stamped', '1.2.10-alpha.202601011000.bbbbbbb')).toMatchObject({ code: 1, stdout: '' })
  }, TIMEOUT)

  it('refuses a version that is not a release version', () => {
    for (const version of ['1.2.3', '1.2.3-rc.1', 'latest']) {
      expect({ version, code: checkAt('later', version).code }).toEqual({ version, code: 1 })
    }
  }, TIMEOUT)
})
