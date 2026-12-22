// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeAll, afterAll, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { z } from 'zod'

setDefaultTimeout(30_000)

const root = join(import.meta.dir, '../..')
const library = join(root, '.github/scripts/beta-keycloak.sh').replace(/\\/g, '/')
const demoUsersDir = join(root, 'scripts/seed/demo-users')

const DemoUser = z.object({
  username: z.string(),
  attributes: z.object({ fhirUser: z.array(z.string()).length(1) }),
  credentials: z.array(z.object({ type: z.literal('password'), value: z.string().min(8), temporary: z.literal(false) })).length(1),
})
const SeedBundle = z.object({ entry: z.array(z.object({ resource: z.object({ resourceType: z.string(), id: z.string().optional() }) })) })

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'beta-demo-users-'))
  writeFileSync(join(dir, '.env.beta'), 'KEYCLOAK_ADMIN_PASSWORD=secret\n')
  mkdirSync(join(dir, 'demo-users'))
  writeFileSync(join(dir, 'demo-users', 'sam.json'), JSON.stringify({
    username: 'sam',
    attributes: { fhirUser: ['Patient/sam-example'] },
    credentials: [{ type: 'password', value: 'public-demo', temporary: false }],
  }))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function ensureDemoUsers(keycloak: { container?: boolean; existingId?: string }) {
  const calls = join(dir, 'calls').replace(/\\/g, '/')
  rmSync(calls, { force: true })
  const lookup = keycloak.existingId ? `echo '[{"id":"${keycloak.existingId}","username":"sam"}]'` : "echo '[]'"
  const stubs = `
docker() { ${keycloak.container === false ? 'return 0' : 'echo 172.18.0.5'}; }
sleep() { :; }
curl() {
  case "$*" in
    *openid-connect/token*) cat >/dev/null; echo '{"access_token":"tok"}' ;;
    *"users?username="*) ${lookup} ;;
    *reset-password*) printf 'RESET %s\\n' "$(cat)" >> '${calls}'; echo 204 ;;
    *"-X POST"*) printf 'POST %s\\n' "$*" >> '${calls}'; echo 201 ;;
    *"-X PUT"*) printf 'PUT %s\\n' "$*" >> '${calls}'; echo 204 ;;
    *) return 0 ;;
  esac
}
`
  const deployDir = dir.replace(/\\/g, '/')
  const script = ['set -euo pipefail', stubs, "REALM='maxhealth'", `DEPLOY_DIR='${deployDir}'`, `. '${library}'`, 'ensure_demo_users', 'echo DONE'].join('\n')
  const run = Bun.spawnSync(['bash', '-c', script], { cwd: dir })
  return {
    ok: run.exitCode === 0 && run.stdout.toString().includes('DONE'),
    output: run.stdout.toString() + run.stderr.toString(),
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
  }
}

describe('beta demo accounts', () => {
  it('creates a missing demo account from its declaration', () => {
    const result = ensureDemoUsers({})
    expect(result.ok).toBe(true)
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]).toStartWith('POST')
    expect(result.calls[0]).toContain('/admin/realms/maxhealth/users')
    expect(result.calls[0]).toContain('demo-users/sam.json')
  })

  it('puts the declared password back on an existing account, so a shared login cannot stay changed', () => {
    const result = ensureDemoUsers({ existingId: 'u-1' })
    expect(result.ok).toBe(true)
    const reset = result.calls.find((call) => call.startsWith('RESET'))
    expect(reset).toBe('RESET {"type":"password","value":"public-demo","temporary":false}')
    expect(result.calls.some((call) => call.startsWith('POST'))).toBe(false)
    expect(result.calls.some((call) => call.startsWith('PUT') && call.includes('/users/u-1'))).toBe(true)
  })

  it('lets a first deploy without a Keycloak container go ahead', () => {
    expect(ensureDemoUsers({ container: false })).toMatchObject({ ok: true, calls: [] })
  })
})

describe('declared demo accounts', () => {
  const seeded = new Set(SeedBundle.parse(JSON.parse(readFileSync(join(root, 'scripts/seed/fhir-seed-bundle.json'), 'utf8')))
    .entry.map(({ resource }) => `${resource.resourceType}/${resource.id}`))
  const files = readdirSync(demoUsersDir).filter((file) => file.endsWith('.json'))

  it('declares at least one account', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  for (const file of files) {
    it(`${file} signs in as a record the beta seed creates, under its file name`, () => {
      const user = DemoUser.parse(JSON.parse(readFileSync(join(demoUsersDir, file), 'utf8')))
      expect(`${user.username}.json`).toBe(file)
      expect(seeded.has(user.attributes.fhirUser[0])).toBe(true)
    })
  }
})
