// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeAll, describe, expect, it } from 'bun:test'
import { publicFhirBase, userToken } from './client'
import { PATIENT_A, requireStack, seeded, stackEnv } from './fixtures'

const live = stackEnv()
/** An origin the deployment never admits. */
const UNLISTED = 'https://attacker.example'
/** A look-alike of an allowed origin, which an exact match must refuse. */
const LOOKALIKE = 'http://localhost:4567.attacker.example'
/** An allowed browser origin: config.cors.origins carries the SMART app dev ports. */
const ALLOWED = 'http://localhost:4567'

interface CorsAnswer {
  status: number
  allowOrigin: string | null
  allowCredentials: string | null
  vary: string | null
}

async function cors(node: string, path: string, origin: string, method = 'GET', preflight = false): Promise<CorsAnswer> {
  const res = await fetch(`${node}${path}`, {
    method: preflight ? 'OPTIONS' : method,
    headers: preflight ? { origin, 'access-control-request-method': method } : { origin },
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  await res.text()
  return {
    status: res.status,
    allowOrigin: res.headers.get('access-control-allow-origin'),
    allowCredentials: res.headers.get('access-control-allow-credentials'),
    vary: res.headers.get('vary'),
  }
}

describe.skipIf(!live)('CORS across nodes', () => {
  const env = () => requireStack(live)
  let fhirPath: string
  let dataPath: string

  beforeAll(async () => {
    fhirPath = new URL(publicFhirBase(env())).pathname
    const patient = (await userToken(env(), env().nodes[0], seeded(PATIENT_A), 'openid fhirUser patient/*.read')).patient ?? PATIENT_A.patientId
    dataPath = `${fhirPath}/Patient/${patient}`
  })

  const credentialed = () => [
    ['token', '/auth/token', 'POST'],
    ['FHIR data', dataPath, 'GET'],
    ['admin API', '/admin/fhir-servers', 'GET'],
  ] as const

  it('reflects no unlisted, null or look-alike origin on a credentialed endpoint, by preflight or on the answer, on every node', async () => {
    for (const node of env().nodes) {
      for (const [name, path, method] of credentialed()) {
        for (const origin of [UNLISTED, 'null', LOOKALIKE]) {
          const pre = await cors(node, path, origin, method, true)
          expect(pre.allowOrigin, `${name} preflight ${origin} on ${node}`).toBeNull()
          expect(pre.allowCredentials, `${name} preflight ${origin} on ${node}`).toBeNull()
          const direct = await cors(node, path, origin, method)
          expect(direct.allowOrigin, `${name} ${origin} on ${node}`).toBeNull()
          expect(direct.allowCredentials, `${name} ${origin} on ${node}`).toBeNull()
        }
      }
    }
  })

  it('answers an allowed origin with that exact origin and credentials, and varies on Origin, on every node', async () => {
    for (const node of env().nodes) {
      for (const [name, path, method] of credentialed()) {
        const pre = await cors(node, path, ALLOWED, method, true)
        expect(pre.allowOrigin, `${name} on ${node}`).toBe(ALLOWED)
        expect(pre.allowCredentials, `${name} on ${node}`).toBe('true')
        expect(pre.vary ?? '', `${name} on ${node}`).toContain('Origin')
      }
    }
  })

  it('lets any origin read discovery but never with credentials, on every node', async () => {
    const discovery = [
      `${fhirPath}/.well-known/smart-configuration`,
      `${fhirPath}/metadata`,
      '/.well-known/smart-configuration',
      '/branding.json',
    ]
    for (const node of env().nodes) {
      for (const path of discovery) {
        const res = await cors(node, path, UNLISTED)
        expect(res.allowOrigin, `${path} on ${node}`).toBeOneOf([UNLISTED, '*'])
        expect(res.allowCredentials, `${path} on ${node}`).toBeNull()
      }
    }
  })
})
