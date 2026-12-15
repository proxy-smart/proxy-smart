// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { generateKeyPairSync } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import KcAdminClient from '@keycloak/keycloak-admin-client'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { PATIENT_B, PUBLIC_CLIENT, REALM, REPO_ROOT, SHORT_LIVED_CLIENT, SHORT_LIVED_SECONDS, stackEnvVars, type StackEnv } from './fixtures'
import { summarize, writeSummary } from './summary'
import { elapsedUntil } from './client'

const PROJECT = process.env.ADVERSARIAL_PROJECT ?? 'proxy-smart-adversarial'
const COMPOSE_FILE = join(REPO_ROOT, 'testing', 'adversarial', 'docker-compose.yml')
const PORTS = {
  postgres: Number(process.env.ADVERSARIAL_PG_PORT ?? 55432),
  keycloak: Number(process.env.ADVERSARIAL_KC_PORT ?? 58080),
  hapi: Number(process.env.ADVERSARIAL_HAPI_PORT ?? 58081),
  nodes: (process.env.ADVERSARIAL_NODE_PORTS ?? '58445,58446').split(',').map(Number),
}
const PUBLIC_URL = process.env.ADVERSARIAL_PUBLIC_URL ?? 'http://localhost:8445'
const RESULTS = process.env.ADVERSARIAL_RESULTS_DIR ?? join(tmpdir(), PROJECT)
const BACKEND = join(REPO_ROOT, 'backend')
/** Run in this order; the last stops the FHIR server. */
const SUITES = ['compartment', 'bundles', 'tokens', 'node-state', 'consent', 'mcp', 'upstream-failure'].map((name) => `test/adversarial/${name}.test.ts`)

/** The image a file pins, so this stack runs the versions the other stacks run. */
function pinnedImage(file: string, pattern: RegExp): string {
  const match = pattern.exec(readFileSync(join(REPO_ROOT, file), 'utf8'))
  if (!match) throw new Error(`${file} names no image matching ${pattern}`)
  return match[1]
}

const images = (): Record<string, string> => ({
  KEYCLOAK_IMAGE: pinnedImage('Dockerfile.keycloak', /^FROM (quay\.io\/keycloak\/keycloak:\S+)/m),
  HAPI_IMAGE: pinnedImage('docker-compose.beta.yml', /image: (hapiproject\/hapi:\S+)/),
})

function composeArgs(): string[] {
  return ['compose', '-p', PROJECT, '-f', COMPOSE_FILE]
}

function composeEnv(): Record<string, string> {
  return {
    ...images(),
    ADVERSARIAL_PG_PORT: String(PORTS.postgres),
    ADVERSARIAL_KC_PORT: String(PORTS.keycloak),
    ADVERSARIAL_HAPI_PORT: String(PORTS.hapi),
    ADVERSARIAL_PUBLIC_URL: PUBLIC_URL,
  }
}

function docker(args: string[]): void {
  const run = Bun.spawnSync(['docker', ...args], { env: { ...process.env, ...composeEnv() }, stdout: 'pipe', stderr: 'pipe' })
  if (run.exitCode !== 0) throw new Error(`docker ${args.join(' ')} failed:\n${run.stdout.toString()}${run.stderr.toString()}`)
}

async function waitFor(what: string, ready: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const elapsed = await elapsedUntil(() => ready().catch(() => false), timeoutMs, 2000)
  console.info(`  ready: ${what} (${Math.round(elapsed / 1000)}s)`)
}

const answers = (url: string) => async () => (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok

const keycloakUrl = `http://localhost:${PORTS.keycloak}`
const hapiUrl = `http://localhost:${PORTS.hapi}/fhir`

async function seedFhir(): Promise<void> {
  const res = await fetch(hapiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/fhir+json' },
    body: readFileSync(join(REPO_ROOT, 'scripts', 'seed', 'fhir-seed-bundle.json'), 'utf8'),
  })
  if (!res.ok) throw new Error(`seeding the FHIR fixtures answered ${res.status}: ${(await res.text()).slice(0, 500)}`)
}

/** Patient B, and a copy of the public test client whose tokens expire within seconds. */
async function seedKeycloak(): Promise<void> {
  const admin = new KcAdminClient({ baseUrl: keycloakUrl, realmName: 'master' })
  await admin.auth({ grantType: 'password', clientId: 'admin-cli', username: 'admin', password: 'admin' })
  admin.setConfig({ realmName: REALM })

  if ((await admin.users.find({ username: PATIENT_B.username, exact: true })).length === 0) {
    await admin.users.create({
      username: PATIENT_B.username,
      enabled: true,
      emailVerified: true,
      email: `${PATIENT_B.username}@example.org`,
      firstName: 'Adversarial',
      lastName: 'Patient B',
      attributes: { fhirUser: [`Patient/${PATIENT_B.patientId}`] },
      credentials: [{ type: 'password', value: PATIENT_B.password, temporary: false }],
    })
  }

  const [template] = await admin.clients.find({ clientId: PUBLIC_CLIENT })
  if (!template?.id) throw new Error(`${PUBLIC_CLIENT} is missing from the imported realm`)
  if ((await admin.clients.find({ clientId: SHORT_LIVED_CLIENT })).length > 0) return
  const { id: templateId, ...representation } = template
  const { id } = await admin.clients.create({
    ...representation,
    clientId: SHORT_LIVED_CLIENT,
    name: 'Short-lived token client',
    attributes: { ...template.attributes, 'access.token.lifespan': String(SHORT_LIVED_SECONDS) },
  })
  const assigned = [
    ...(await admin.clients.listDefaultClientScopes({ id: templateId })).map((scope) => ({ scope, kind: 'default' as const })),
    ...(await admin.clients.listOptionalClientScopes({ id: templateId })).map((scope) => ({ scope, kind: 'optional' as const })),
  ]
  for (const { scope, kind } of assigned) {
    if (!scope.id) continue
    if (kind === 'default') await admin.clients.addDefaultClientScope({ id, clientScopeId: scope.id })
    else await admin.clients.addOptionalClientScope({ id, clientScopeId: scope.id })
  }
}

interface StackState {
  pids: number[]
  keyDir: string
  env: StackEnv
}

const STATE_FILE = join(RESULTS, 'stack.json')

function startNode(port: number, signingKeyFile: string): number {
  const log = join(RESULTS, `node-${port}.log`)
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    BASE_URL: PUBLIC_URL,
    KEYCLOAK_BASE_URL: keycloakUrl,
    KEYCLOAK_REALM: REALM,
    KEYCLOAK_ADMIN_CLIENT_ID: 'admin-service',
    KEYCLOAK_ADMIN_CLIENT_SECRET: 'admin-service-secret',
    ALLOW_DEV_FIXTURE_SECRET: 'true',
    SHL_EXCHANGE_CLIENT_ID: 'shl-exchange',
    SHL_EXCHANGE_CLIENT_SECRET: 'shl-exchange-dev-secret',
    FHIR_SERVER_BASE: hapiUrl,
    DATABASE_URL: `postgres://postgres:postgres@localhost:${PORTS.postgres}/proxy_smart`,
    SMART_LAUNCH_SECRET: `adversarial-${PROJECT}-launch-secret-0123456789`,
    PROXY_SIGNING_KEY_FILE: signingKeyFile,
    PROXY_SIGNING_JWKS_URL: `http://host.docker.internal:${PORTS.nodes[0]}/.well-known/jwks.json`,
    DATA_DIR: join(RESULTS, `data-${port}`),
    LOG_LEVEL: 'info',
  }
  mkdirSync(env.DATA_DIR, { recursive: true })
  const child = Bun.spawn(['bun', 'run', 'src/index.ts'], { cwd: BACKEND, env, stdout: Bun.file(log), stderr: Bun.file(`${log}.err`), detached: true })
  child.unref()
  return child.pid
}

function hapiContainer(): string {
  const run = Bun.spawnSync(['docker', ...composeArgs(), 'ps', '-q', 'hapi'], { env: { ...process.env, ...composeEnv() }, stdout: 'pipe', stderr: 'pipe' })
  const id = run.stdout.toString().trim()
  if (run.exitCode !== 0 || !id) throw new Error(`the FHIR server container is not running: ${run.stderr.toString()}`)
  return id
}

async function up(): Promise<StackState> {
  mkdirSync(RESULTS, { recursive: true })
  console.info(`Starting ${PROJECT}: Postgres, Keycloak, HAPI FHIR`)
  docker([...composeArgs(), 'up', '-d', '--wait', 'postgres'])
  docker([...composeArgs(), 'up', '-d', 'keycloak', 'hapi'])
  await waitFor('Keycloak', answers(`${keycloakUrl}/realms/${REALM}`), 240_000)
  await waitFor('HAPI FHIR', answers(`${hapiUrl}/metadata`), 240_000)
  await seedFhir()
  await seedKeycloak()

  const keyDir = mkdtempSync(join(tmpdir(), `${PROJECT}-key-`))
  const signingKeyFile = join(keyDir, 'proxy-signing-key.pem')
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  writeFileSync(signingKeyFile, privateKey, { mode: 0o600 })

  // One after the other, as a rolling start brings nodes up: each reconciles Keycloak at boot.
  const state: StackState = { pids: [], keyDir, env: { nodes: [], publicUrl: PUBLIC_URL, keycloakUrl, hapiContainer: hapiContainer() } }
  for (const port of PORTS.nodes) {
    state.pids.push(startNode(port, signingKeyFile))
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
    const url = `http://localhost:${port}`
    await waitFor(`backend node ${url}`, answers(`${url}/health`), 180_000)
    state.env.nodes.push(url)
  }
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  return state
}

function readState(): StackState | null {
  if (!existsSync(STATE_FILE)) return null
  const parsed: unknown = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  return isStackState(parsed) ? parsed : null
}

function isStackState(value: unknown): value is StackState {
  return isRecord(value) && Array.isArray(value.pids) && value.pids.every((pid) => typeof pid === 'number')
    && typeof value.keyDir === 'string' && isRecord(value.env) && Array.isArray(value.env.nodes)
}

function down(): void {
  const state = readState()
  for (const pid of state?.pids ?? []) {
    try {
      process.kill(pid)
    } catch {
      console.info(`  backend process ${pid} had already exited`)
    }
  }
  if (state) rmSync(state.keyDir, { recursive: true, force: true })
  rmSync(STATE_FILE, { force: true })
  console.info(`Removing ${PROJECT}`)
  docker([...composeArgs(), 'down', '-v', '--remove-orphans'])
}

async function runSuites(env: StackEnv): Promise<number> {
  let failed = 0
  for (const suite of SUITES) {
    const report = join(RESULTS, `${suite.split('/').pop()}.junit.xml`)
    const run = Bun.spawn(['bun', 'test', '--timeout', '180000', `./${suite}`, '--reporter=junit', `--reporter-outfile=${report}`], {
      cwd: BACKEND,
      env: { ...process.env, ...stackEnvVars(env) },
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if ((await run.exited) !== 0) failed++
  }
  return failed
}

async function test(env: StackEnv): Promise<number> {
  const failedSuites = await runSuites(env)
  const summary = summarize(RESULTS, SUITES)
  writeSummary(RESULTS, summary)
  const stepSummary = optionalString(process.env.GITHUB_STEP_SUMMARY)
  if (stepSummary) appendFileSync(stepSummary, readFileSync(join(RESULTS, 'summary.md'), 'utf8'))
  console.info(`\n${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped; results in ${RESULTS}`)
  return failedSuites > 0 || summary.failed > 0 || summary.passed === 0 ? 1 : 0
}

async function run(): Promise<number> {
  const stop = () => {
    down()
    process.exit(130)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    return await test((await up()).env)
  } finally {
    down()
  }
}

async function main(command: string): Promise<number> {
  switch (command) {
    case 'run':
      return run()
    case 'up':
      console.info(Object.entries(stackEnvVars((await up()).env)).map(([key, value]) => `${key}=${value}`).join('\n'))
      return 0
    case 'test': {
      const state = readState()
      if (!state) throw new Error(`no stack is up (${STATE_FILE} is missing); run the up command first`)
      return test(state.env)
    }
    case 'down':
      down()
      return 0
    default:
      console.error('usage: bun run test/adversarial/stack.ts [run|up|test|down]')
      return 2
  }
}

process.exit(await main(process.argv[2] ?? 'run'))
