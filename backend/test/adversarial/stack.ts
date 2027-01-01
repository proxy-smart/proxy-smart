// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { generateKeyPairSync } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import KcAdminClient from '@keycloak/keycloak-admin-client'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { ADMIN_SERVICE, APP_STATE_ATTRIBUTES, CARER, IMAGING_SCOPES, LABORATORY_SCOPE, NARROW_SCOPES, ORTHANC_USER, PATIENT_B, PUBLIC_CLIENT, REALM, RELATIVE_OF_A, REPO_ROOT, SHORT_LIVED_CLIENT, SHORT_LIVED_SECONDS, TASK_APP_URL, stackEnvVars, type StackEnv } from './fixtures'
import { orthancAuthorization, seedDicom, seedSecondFhir, seedTenantRealm, seedAddedRecords } from './seeds'
import { summarize, writeSummary } from './summary'
import { elapsedUntil } from './client'

const PROJECT = process.env.ADVERSARIAL_PROJECT ?? 'proxy-smart-adversarial'
const COMPOSE_FILE = join(REPO_ROOT, 'testing', 'adversarial', 'docker-compose.yml')
const PORTS = {
  postgres: Number(process.env.ADVERSARIAL_PG_PORT ?? 55432),
  keycloak: Number(process.env.ADVERSARIAL_KC_PORT ?? 58080),
  hapi: Number(process.env.ADVERSARIAL_HAPI_PORT ?? 58081),
  hapiSecond: Number(process.env.ADVERSARIAL_HAPI_SECOND_PORT ?? 58082),
  orthanc: Number(process.env.ADVERSARIAL_ORTHANC_PORT ?? 58042),
  healthLake: Number(process.env.ADVERSARIAL_HEALTHLAKE_PORT ?? 58083),
  nodes: (process.env.ADVERSARIAL_NODE_PORTS ?? '58445,58446').split(',').map(Number),
}
const PUBLIC_URL = process.env.ADVERSARIAL_PUBLIC_URL ?? 'http://localhost:8445'
/** `healthlake` puts HAPI behind the answers Amazon HealthLake gives (healthlake-like.ts). */
const HEALTHLAKE_LIKE = process.env.ADVERSARIAL_UPSTREAM === 'healthlake'
const RESULTS = process.env.ADVERSARIAL_RESULTS_DIR ?? join(tmpdir(), PROJECT)
const BACKEND = join(REPO_ROOT, 'backend')
/** Stops the FHIR server mid-run, so it runs on its own after the others. */
const FAILURE_SUITE = 'upstream-failure'
/** Network loss is the same whatever the server answers, so it is tried on HAPI alone. */
const LONE_SUITES = HEALTHLAKE_LIKE ? [] : [FAILURE_SUITE]
const TEST_SUFFIX = '.test.ts'
const SUITES = readdirSync(import.meta.dir)
  .filter((file) => file.endsWith(TEST_SUFFIX))
  .map((file) => file.slice(0, -TEST_SUFFIX.length))
  .filter((suite) => suite !== FAILURE_SUITE)
  .sort()

/** The image a file pins, so this stack runs the versions the other stacks run. */
function pinnedImage(file: string, pattern: RegExp): string {
  const match = pattern.exec(readFileSync(join(REPO_ROOT, file), 'utf8'))
  if (!match) throw new Error(`${file} names no image matching ${pattern}`)
  return match[1]
}

const images = (): Record<string, string> => ({
  KEYCLOAK_IMAGE: pinnedImage('Dockerfile.keycloak', /^FROM (quay\.io\/keycloak\/keycloak:\S+)/m),
  HAPI_IMAGE: pinnedImage('docker-compose.beta.yml', /image: (hapiproject\/hapi:\S+)/),
  ORTHANC_IMAGE: pinnedImage('docker-compose.beta.yml', /image: (orthancteam\/orthanc:\S+)/),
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
    ADVERSARIAL_HAPI_SECOND_PORT: String(PORTS.hapiSecond),
    ADVERSARIAL_ORTHANC_PORT: String(PORTS.orthanc),
    ADVERSARIAL_ORTHANC_USERNAME: ORTHANC_USER.username,
    ADVERSARIAL_ORTHANC_PASSWORD: ORTHANC_USER.password,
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
const hapiSecondUrl = `http://localhost:${PORTS.hapiSecond}/fhir`
const healthLakeUrl = `http://localhost:${PORTS.healthLake}/r4`
const orthancUrl = `http://localhost:${PORTS.orthanc}`
const orthancAnswers = async () => (await fetch(`${orthancUrl}/system`, { headers: { authorization: orthancAuthorization() }, signal: AbortSignal.timeout(5000) })).ok

async function seedFhir(): Promise<void> {
  const res = await fetch(hapiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/fhir+json' },
    body: readFileSync(join(REPO_ROOT, 'scripts', 'seed', 'fhir-seed-bundle.json'), 'utf8'),
  })
  if (!res.ok) throw new Error(`seeding the FHIR fixtures answered ${res.status}: ${(await res.text()).slice(0, 500)}`)
}

/** Patient B and Patient A's relative, resource-type scopes on the public test client, and a copy of it whose tokens expire within seconds. */
async function seedKeycloak(): Promise<void> {
  const admin = new KcAdminClient({ baseUrl: keycloakUrl, realmName: 'master' })
  await admin.auth({ grantType: 'password', clientId: 'admin-cli', username: 'admin', password: 'admin' })
  await seedTenantRealm(admin, keycloakUrl)
  admin.setConfig({ realmName: REALM })

  const accounts = [
    { ...PATIENT_B, lastName: 'Patient B', fhirUser: `Patient/${PATIENT_B.patientId}` },
    { ...CARER, lastName: 'Carer', fhirUser: `RelatedPerson/${RELATIVE_OF_A.id}` },
  ]
  for (const { username, password, lastName, fhirUser } of accounts) {
    if ((await admin.users.find({ username, exact: true })).length > 0) continue
    await admin.users.create({
      username,
      enabled: true,
      emailVerified: true,
      email: `${username}@example.org`,
      firstName: 'Adversarial',
      lastName,
      attributes: { fhirUser: [fhirUser] },
      credentials: [{ type: 'password', value: password, temporary: false }],
    })
  }

  const [template] = await admin.clients.find({ clientId: PUBLIC_CLIENT })
  if (!template?.id) throw new Error(`${PUBLIC_CLIENT} is missing from the imported realm`)
  const templateId = template.id
  await admin.clients.update({ id: templateId }, { ...template, attributes: { ...template.attributes, ...APP_STATE_ATTRIBUTES } })
  for (const name of [...NARROW_SCOPES, ...IMAGING_SCOPES, LABORATORY_SCOPE]) {
    const existing = (await admin.clientScopes.find()).find((scope) => scope.name === name)
    const clientScopeId = existing?.id ?? (await admin.clientScopes.create({
      name, protocol: 'openid-connect', attributes: { 'include.in.token.scope': 'true', 'display.on.consent.screen': 'false' },
    })).id
    await admin.clients.addOptionalClientScope({ id: templateId, clientScopeId })
  }

  if ((await admin.clients.find({ clientId: SHORT_LIVED_CLIENT })).length > 0) return
  const { id: _templateId, ...representation } = template
  const { id } = await admin.clients.create({
    ...representation,
    clientId: SHORT_LIVED_CLIENT,
    name: 'Short-lived token client',
    attributes: { ...template.attributes, 'access.token.lifespan': String(SHORT_LIVED_SECONDS), launch_url: TASK_APP_URL },
  })
  for (const scope of await admin.clients.listDefaultClientScopes({ id: templateId })) {
    if (scope.id) await admin.clients.addDefaultClientScope({ id, clientScopeId: scope.id })
  }
  for (const scope of await admin.clients.listOptionalClientScopes({ id: templateId })) {
    if (scope.id) await admin.clients.addOptionalClientScope({ id, clientScopeId: scope.id })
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
    KEYCLOAK_ADMIN_CLIENT_ID: ADMIN_SERVICE.id,
    KEYCLOAK_ADMIN_CLIENT_SECRET: ADMIN_SERVICE.secret,
    ALLOW_DEV_FIXTURE_SECRET: 'true',
    SHL_EXCHANGE_CLIENT_ID: 'shl-exchange',
    SHL_EXCHANGE_CLIENT_SECRET: 'shl-exchange-dev-secret',
    FHIR_SERVER_BASE: `${HEALTHLAKE_LIKE ? healthLakeUrl : hapiUrl},${hapiSecondUrl}`,
    DICOMWEB_BASE_URL: `${orthancUrl}/dicom-web`,
    DICOMWEB_USERNAME: ORTHANC_USER.username,
    DICOMWEB_PASSWORD: ORTHANC_USER.password,
    PROXY_SMART_EXTENSIONS: join(import.meta.dir, 'tenant-extension.ts'),
    DATABASE_URL: `postgres://postgres:postgres@localhost:${PORTS.postgres}/proxy_smart`,
    SMART_LAUNCH_SECRET: `adversarial-${PROJECT}-launch-secret-0123456789`,
    PROXY_SIGNING_KEY_FILE: signingKeyFile,
    PROXY_SIGNING_JWKS_URL: `http://host.docker.internal:${PORTS.nodes[0]}/.well-known/jwks.json`,
    DATA_DIR: join(RESULTS, `data-${port}`),
    LOG_LEVEL: 'info',
  }
  mkdirSync(env.DATA_DIR, { recursive: true })
  return startProcess(['bun', 'run', 'src/index.ts'], env, log)
}

function startProcess(command: string[], env: Record<string, string | undefined>, log: string): number {
  const child = Bun.spawn(command, { cwd: BACKEND, env, stdout: Bun.file(log), stderr: Bun.file(`${log}.err`), detached: true })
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
  console.info(`Starting ${PROJECT}: Postgres, Keycloak, two HAPI FHIR servers, Orthanc`)
  docker([...composeArgs(), 'up', '-d', '--wait', 'postgres'])
  docker([...composeArgs(), 'up', '-d', 'keycloak', 'hapi', 'hapi-second', 'orthanc'])
  await waitFor('Keycloak', answers(`${keycloakUrl}/realms/${REALM}`), 240_000)
  await waitFor('HAPI FHIR', answers(`${hapiUrl}/metadata`), 240_000)
  await waitFor('second HAPI FHIR', answers(`${hapiSecondUrl}/metadata`), 240_000)
  await waitFor('Orthanc', orthancAnswers, 120_000)
  await seedFhir()
  await seedAddedRecords(hapiUrl)
  await seedSecondFhir(hapiSecondUrl)
  await seedDicom(orthancUrl)
  await seedKeycloak()

  const keyDir = mkdtempSync(join(tmpdir(), `${PROJECT}-key-`))
  const signingKeyFile = join(keyDir, 'proxy-signing-key.pem')
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  writeFileSync(signingKeyFile, privateKey, { mode: 0o600 })

  // One after the other, as a rolling start brings nodes up: each reconciles Keycloak at boot.
  const state: StackState = { pids: [], keyDir, env: { nodes: [], publicUrl: PUBLIC_URL, keycloakUrl, hapiContainer: hapiContainer() } }
  if (HEALTHLAKE_LIKE) {
    state.pids.push(startProcess(['bun', 'run', 'test/adversarial/healthlake-like.ts', String(PORTS.healthLake), hapiUrl], process.env, join(RESULTS, 'healthlake-like.log')))
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
    await waitFor('HealthLake-like FHIR server', answers(`${healthLakeUrl}/metadata`), 30_000)
  }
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

async function runSuites(env: StackEnv, suites: string[]): Promise<number> {
  let failed = 0
  for (const suite of suites) {
    const report = join(RESULTS, `${suite}.junit.xml`)
    const run = Bun.spawn(['bun', 'test', '--timeout', '300000', `./test/adversarial/${suite}.test.ts`, '--reporter=junit', `--reporter-outfile=${report}`], {
      cwd: BACKEND,
      env: { ...process.env, ...stackEnvVars(env) },
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if ((await run.exited) !== 0) failed++
  }
  return failed
}

/** Every suite that ran, in the job summary and in summary.json; fails when any scenario failed or none passed. */
function report(): number {
  const summary = summarize(RESULTS, [...SUITES, ...LONE_SUITES])
  writeSummary(RESULTS, summary)
  const stepSummary = optionalString(process.env.GITHUB_STEP_SUMMARY)
  if (stepSummary) appendFileSync(stepSummary, readFileSync(join(RESULTS, 'summary.md'), 'utf8'))
  console.info(`\n${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped; results in ${RESULTS}`)
  return summary.failed > 0 || summary.passed === 0 ? 1 : 0
}

async function run(): Promise<number> {
  const stop = () => {
    down()
    process.exit(130)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const { env } = await up()
    const failed = await runSuites(env, SUITES) + await runSuites(env, LONE_SUITES)
    return Math.max(report(), failed > 0 ? 1 : 0)
  } finally {
    down()
  }
}

function stateEnv(): StackEnv {
  const state = readState()
  if (!state) throw new Error(`no stack is up (${STATE_FILE} is missing); run the up command first`)
  return state.env
}

async function main(command: string, args: string[]): Promise<number> {
  switch (command) {
    case 'run':
      return run()
    case 'up':
      console.info(Object.entries(stackEnvVars((await up()).env)).map(([key, value]) => `${key}=${value}`).join('\n'))
      return 0
    case 'test':
      return (await runSuites(stateEnv(), args.length > 0 ? args : SUITES)) > 0 ? 1 : 0
    case 'report':
      return report()
    case 'down':
      down()
      return 0
    default:
      console.error('usage: bun run test/adversarial/stack.ts run | up | test [suite...] | report | down')
      return 2
  }
}

process.exit(await main(process.argv[2] ?? 'run', process.argv.slice(3)))
