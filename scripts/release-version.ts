// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { baseVersion, nextReleaseVersion } from '@max-health-inc/config/vite/release'

export const STAGES = ['alpha', 'beta', 'RELEASE'] as const
export type Stage = (typeof STAGES)[number]

export interface Tag {
  name: string
  commit: string
}

export interface ReleaseInputs {
  stage: Stage
  packageVersion: string
  tags: readonly Tag[]
  sha: string
  committedAt: Date
}

const RELEASE_TAG = /^v(\d+\.\d+\.\d+)-RELEASE\.\d{12}\.[0-9a-f]+$/
const STAGE_TAG = /^v\d+\.\d+\.\d+-(alpha|beta|RELEASE)\.\d{12}\.([0-9a-f]+)$/
const SHA = /^[0-9a-f]{9,40}$/

export function isStage(value: string): value is Stage {
  return STAGES.some(stage => stage === value)
}

export function buildNumber(date: Date): string {
  return date.toISOString().replace(/\D/g, '').slice(0, 12)
}

/** `git ls-remote --tags` output as tags, an annotated tag resolved to its commit. */
export function parseRemoteTags(output: string): Tag[] {
  const tags = new Map<string, string>()
  for (const line of output.split('\n')) {
    const [commit, ref] = line.trim().split(/\s+/)
    if (!commit || !ref?.startsWith('refs/tags/')) continue
    const name = ref.slice('refs/tags/'.length)
    if (name.endsWith('^{}')) tags.set(name.slice(0, -3), commit)
    else if (!tags.has(name)) tags.set(name, commit)
  }
  return [...tags].map(([name, commit]) => ({ name, commit }))
}

function latestRelease(tags: readonly Tag[], sha: string): string | null {
  const bases = tags.flatMap(tag => {
    const base = tag.commit === sha ? undefined : RELEASE_TAG.exec(tag.name)?.[1]
    return base ? [base] : []
  })
  return bases.sort(Bun.semver.order).at(-1) ?? null
}

export function releaseVersion({ stage, packageVersion, tags, sha, committedAt }: ReleaseInputs): string {
  const commit = sha.toLowerCase()
  if (!SHA.test(commit)) throw new Error(`${sha} is not a commit sha`)
  const short = commit.slice(0, 9)
  const released = tags.find(tag => {
    const parsed = STAGE_TAG.exec(tag.name)
    return tag.commit === commit && parsed?.[1] === stage && parsed[2] === short
  })
  if (released) return released.name.slice(1)
  const base = nextReleaseVersion(baseVersion(packageVersion), latestRelease(tags, commit))
  return `${base}-${stage}.${buildNumber(committedAt)}.${short}`
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

if (import.meta.main) {
  const [stage = '', ref = 'HEAD'] = process.argv.slice(2)
  if (!isStage(stage)) {
    console.error(`usage: bun scripts/release-version.ts <${STAGES.join('|')}> [ref]`)
    process.exit(2)
  }
  const manifest: unknown = JSON.parse(readFileSync('package.json', 'utf8'))
  const packageVersion = typeof manifest === 'object' && manifest !== null && 'version' in manifest ? manifest.version : undefined
  if (typeof packageVersion !== 'string') {
    console.error('package.json has no version')
    process.exit(2)
  }
  console.log(releaseVersion({
    stage,
    packageVersion,
    tags: parseRemoteTags(git('ls-remote', '--tags', 'origin', 'v*')),
    sha: git('rev-parse', `${ref}^{commit}`),
    committedAt: new Date(git('show', '-s', '--format=%cI', ref)),
  }))
}
