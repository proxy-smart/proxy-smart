// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const privateScopes = ['@max-health-inc/', '@quotentiroler/', '@babelfhir-ts/', '@proxy-smart/']
const fields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8'))
const asDeps = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)])) : {}

const workspaces = (process.env.BUN_WORKSPACES ?? '').trim().split(/\s+/).filter(Boolean)
const local = new Set(workspaces.map((dir) => String(readJson(join(dir, 'package.json')).name)))

for (const path of ['package.json', ...workspaces.map((dir) => join(dir, 'package.json'))]) {
  const manifest = readJson(path)
  for (const field of fields) {
    const deps = asDeps(manifest[field])
    const dropped = Object.keys(deps).filter((name) => privateScopes.some((s) => name.startsWith(s)) && !local.has(name))
    if (!dropped.length) continue
    for (const name of dropped) delete deps[name]
    manifest[field] = deps
    console.log(`${path} ${field}: dropped ${dropped.join(', ')}`)
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
}
