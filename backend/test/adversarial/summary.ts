// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

export type Outcome = 'passed' | 'failed' | 'skipped'

export interface ScenarioResult {
  suite: string
  group: string
  name: string
  outcome: Outcome
}

export interface SuiteSummary {
  timestamp: string
  commit: string | null
  runUrl: string | null
  passed: number
  failed: number
  skipped: number
  scenarios: ScenarioResult[]
}

const unescape = (text: string): string =>
  text.replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')

const attribute = (tag: string, name: string): string => unescape(new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

/** The test cases of one bun JUnit report; a suite that wrote none counts as one failed scenario. */
export function junitScenarios(xml: string, suite: string): ScenarioResult[] {
  const cases = [...xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)]
  return cases.map(([, tag, , body = '']) => ({
    suite,
    group: attribute(tag, 'classname'),
    name: attribute(tag, 'name'),
    outcome: /<failure\b|<error\b/.test(body) ? 'failed' : /<skipped\b/.test(body) ? 'skipped' : 'passed',
  }))
}

export function summarize(resultsDir: string, suites: string[]): SuiteSummary {
  const scenarios = suites.flatMap((path) => {
    const suite = path.split('/').pop()?.replace(/\.test\.ts$/, '') ?? path
    const report = join(resultsDir, `${path.split('/').pop()}.junit.xml`)
    const found = existsSync(report) ? junitScenarios(readFileSync(report, 'utf8'), suite) : []
    return found.length > 0 ? found : [{ suite, group: suite, name: 'suite produced no results', outcome: 'failed' as const }]
  })
  const count = (outcome: Outcome) => scenarios.filter((s) => s.outcome === outcome).length
  const server = process.env.GITHUB_SERVER_URL
  const repository = process.env.GITHUB_REPOSITORY
  const runId = process.env.GITHUB_RUN_ID
  return {
    timestamp: new Date().toISOString(),
    commit: process.env.GITHUB_SHA ?? null,
    runUrl: server && repository && runId ? `${server}/${repository}/actions/runs/${runId}` : null,
    passed: count('passed'),
    failed: count('failed'),
    skipped: count('skipped'),
    scenarios,
  }
}

const MARK: Record<Outcome, string> = { passed: 'pass', failed: '**FAIL**', skipped: 'skipped' }

export function markdown(summary: SuiteSummary): string {
  const rows = summary.scenarios.map((s) => `| ${s.suite} | ${s.group.replaceAll('|', '/')} | ${s.name.replaceAll('|', '/')} | ${MARK[s.outcome]} |`)
  return [
    '## Adversarial multi-node authorization suite',
    '',
    `Two backend nodes sharing one PostgreSQL and one Keycloak: **${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped**.`,
    '',
    '| Suite | Scenario | Attack | Result |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')
}

export function writeSummary(resultsDir: string, summary: SuiteSummary): void {
  writeFileSync(join(resultsDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  writeFileSync(join(resultsDir, 'summary.md'), markdown(summary))
}
