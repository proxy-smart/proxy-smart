// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect , setDefaultTimeout } from 'bun:test'

// Each case starts bash several times, which takes seconds on Windows.
setDefaultTimeout(30_000)
import { join } from 'path'

const library = join(import.meta.dir, '../../.github/scripts/deploy-inputs.sh').replace(/\\/g, '/')

function run(body: string, env: Record<string, string> = {}) {
  const script = ['set -euo pipefail', `. '${library}'`, body].join('\n')
  const result = Bun.spawnSync(['bash', '-c', script], { env: { PATH: process.env.PATH ?? '', ...env } })
  return { code: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString() }
}

describe('backend image selection', () => {
  const env = { STANDARD_IMAGE: 'ghcr.io/proxy-smart/proxy-smart/backend', IMAGE_TAG: 'beta-1.2.3', WAIT_SECONDS: '90', POLL_SECONDS: '30' }
  const withRegistry = (existsAfterPolls: number) =>
    `polls=0; sleep() { polls=$((polls + 1)); }; image_exists() { [ "$polls" -ge ${existsAfterPolls} ]; }; resolve_backend_image; echo "polls=$polls"`

  it('deploys the standard image when no extended image is configured', () => {
    expect(run(withRegistry(0), env).stdout).toBe('ghcr.io/proxy-smart/proxy-smart/backend:beta-1.2.3\npolls=0')
  })

  it('waits for the extended image to carry the same tag', () => {
    const result = run(withRegistry(2), { ...env, EXTENDED_IMAGE: 'ghcr.io/example/extended/backend' })
    expect(result.stdout).toBe('ghcr.io/example/extended/backend:beta-1.2.3\npolls=2')
  })

  it('falls back to the standard image with a warning once the wait is over', () => {
    const result = run(withRegistry(99), { ...env, EXTENDED_IMAGE: 'ghcr.io/example/extended/backend' })
    expect(result.stdout).toBe('ghcr.io/proxy-smart/proxy-smart/backend:beta-1.2.3\npolls=3')
    expect(result.stderr).toContain('::warning::ghcr.io/example/extended/backend:beta-1.2.3 did not appear within 90s')
  })

  it('refuses an extended image that names a tag or is not an image repository', () => {
    for (const extended of ['ghcr.io/example/backend:latest', 'GHCR.io/Example/Backend', 'backend', 'ghcr.io/example/backend;rm']) {
      const result = run(withRegistry(0), { ...env, EXTENDED_IMAGE: extended })
      expect({ extended, image: result.stdout }).toEqual({ extended, image: 'ghcr.io/proxy-smart/proxy-smart/backend:beta-1.2.3\npolls=0' })
      expect(result.stderr).toContain('::warning::')
    }
  })

  it('tells registry namespaces apart, Docker Hub included', () => {
    const result = run([
      'image_namespace ghcr.io/proxy-smart/proxy-smart/backend',
      'image_namespace ghcr.io/example/backend:beta-1',
      'image_namespace example/backend',
      'image_namespace registry.local:5000/team/backend',
      'image_registry ghcr.io/example/backend:beta-1',
    ].join('\n'))
    expect(result.stdout.split('\n')).toEqual(['ghcr.io/proxy-smart', 'ghcr.io/example', 'docker.io/example', 'registry.local:5000/team', 'ghcr.io'])
  })

  it('accepts only lowercase domain names as tenant domains', () => {
    const verdicts = ['beta.proxy-smart.com', 'Beta.example.org', 'example', 'beta.example.org/x', '-a.example.org', 'a_b.example.org']
      .map((domain) => run(`is_domain_name '${domain}' && echo yes || echo no`).stdout)
    expect(verdicts).toEqual(['yes', 'no', 'no', 'no', 'no', 'no'])
  })
})

describe('extra environment', () => {
  const reserved = 'BACKEND_IMAGE KEYCLOAK_REALM'

  it('passes KEY=VALUE lines through and skips blanks and comments', () => {
    const result = run(`validate_extra_env ${reserved}`, { EXTRA_ENV: 'FEATURE_X=on\r\n\n# note\nURL=https://a.example/?q=1=2\n  \nEMPTY=' })
    expect(result.code).toBe(0)
    expect(result.stdout.split('\n')).toEqual(['FEATURE_X=on', 'URL=https://a.example/?q=1=2', 'EMPTY='])
  })

  it('fails on a malformed line without printing its value', () => {
    const result = run(`validate_extra_env ${reserved}`, { EXTRA_ENV: 'GOOD=1\nnot a pair s3cret\n1BAD=s3cret\nBAD-KEY=s3cret' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('line 2 is not KEY=VALUE')
    expect(result.stderr).toContain('line 3 is not KEY=VALUE')
    expect(result.stderr).toContain('line 4 is not KEY=VALUE')
    expect(result.stderr).not.toContain('s3cret')
  })

  it('refuses keys the deploy sets itself and keys set twice', () => {
    const result = run(`validate_extra_env ${reserved}`, { EXTRA_ENV: 'BACKEND_IMAGE=s3cret\nA=1\nA=s3cret' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('line 1 sets BACKEND_IMAGE, which the deploy sets itself')
    expect(result.stderr).toContain('line 3 sets A again')
    expect(result.stderr).not.toContain('s3cret')
  })

  it('writes nothing when the secret is unset', () => {
    expect(run(`validate_extra_env ${reserved}`)).toMatchObject({ code: 0, stdout: '' })
  })
})

describe('downstream image repositories', () => {
  it('turns a comma-separated list into matrix targets', () => {
    const result = run(`downstream_repos_json ' acme/images , other-org/extended.image ,, '`)
    expect(JSON.parse(result.stdout)).toEqual([{ owner: 'acme', name: 'images' }, { owner: 'other-org', name: 'extended.image' }])
  })

  it('skips malformed entries with a warning and yields an empty list for none', () => {
    const result = run(`downstream_repos_json 'acme, a/b/c, "x"/y'`)
    expect(JSON.parse(result.stdout)).toEqual([])
    expect(result.stderr).toContain("::warning::Skipping 'acme'")
    expect(JSON.parse(run(`downstream_repos_json ''`).stdout)).toEqual([])
  })
})

describe('service environment for the canary', () => {
  const bun = process.execPath.replace(/\\/g, '/')
  const config = (environment: Record<string, string | null>) =>
    JSON.stringify({ services: { backend: { environment }, keycloak: { environment: { KC: '1' } } } })
  const envOf = (json: string, service = 'backend') =>
    run(`printf '%s' "$CONFIG" | service_env ${service} '${bun}'`, { CONFIG: json })

  it('prints the named service environment as an env file, overlay and env_file entries included', () => {
    const result = envOf(config({ PORT: '8445', KEYCLOAK_ADMIN: 'admin', TENANT_DOMAIN: 'beta.example.com' }))
    expect(result.code).toBe(0)
    expect(result.stdout.split('\n')).toEqual(['PORT=8445', 'KEYCLOAK_ADMIN=admin', 'TENANT_DOMAIN=beta.example.com'])
  })

  it('turns compose dollar escapes back into literal dollars and skips unset entries', () => {
    expect(envOf(config({ PASSWORD: 'p$$w', UNSET: null })).stdout).toBe('PASSWORD=p$w')
  })

  it('fails on a missing service or a value an env file cannot hold, without printing the value', () => {
    expect(envOf(config({ A: '1' }), 'canary').code).not.toBe(0)
    const multiline = envOf(config({ KEY: 'line1\nsecret-line2' }))
    expect(multiline.code).not.toBe(0)
    expect(multiline.stderr).toContain('KEY spans several lines')
    expect(multiline.stderr).not.toContain('secret-line2')
  })
})

describe('beta deploy target', () => {
  const target = (requested: string, configured: string) => run(`beta_deploy_target '${requested}' '${configured}'`)

  it('stays on the VPS until a target is configured or asked for', () => {
    expect(target('', '').stdout).toBe('vps')
    expect(target('', 'external').stdout).toBe('external')
    expect(target('vps', 'external').stdout).toBe('vps')
    expect(target('external', '').stdout).toBe('external')
  })

  it('refuses a target it does not know', () => {
    const result = target('', 'kubernetes')
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("'kubernetes' is neither vps nor external")
  })
})

describe('waiting for a deployed version', () => {
  const reporting = (body: string, answersAfterPolls: number) => [
    'jq() { sed -n \'s/.*"version":"\\([^"]*\\)".*/\\1/p\'; }',
    `count="$(mktemp)"; sleep() { echo x >> "$count"; }`,
    `curl() { [ "$(wc -l < "$count")" -ge ${answersAfterPolls} ] || return 22; printf '%s' '${body}'; }`,
  ].join('\n')
  const wait = (body: string, answersAfterPolls = 0) =>
    run(`${reporting(body, answersAfterPolls)}\nwait_for_version https://beta.example 1.2.3-beta.1.abc; echo "polls=$(wc -l < "$count" | tr -d ' ')"`, { WAIT_SECONDS: '60', POLL_SECONDS: '10' })

  it('returns once the deployment reports the version, with or without its build commit', () => {
    expect(wait('{"version":"1.2.3-beta.1.abc+abcdef"}', 2).stdout).toContain('polls=2')
    expect(wait('{"version":"1.2.3-beta.1.abc"}').code).toBe(0)
  })

  it('gives up on another version, one that only starts the same, or no answer', () => {
    for (const body of ['{"version":"1.2.3-beta.0.aaa"}', '{"version":"1.2.3-beta.1.abcdef"}', '<html>']) {
      const result = wait(body)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('not 1.2.3-beta.1.abc')
    }
  })
})
