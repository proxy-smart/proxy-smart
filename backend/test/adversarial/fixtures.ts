// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { join } from 'path'
import { readFileSync } from 'fs'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { DEV_REALM_EXPORT_PATH, readRealmExport } from '../helpers/realm-exports'

export const REPO_ROOT = join(import.meta.dir, '..', '..', '..')
export const REALM = 'proxy-smart'
export const FHIR_SERVER = 'hapi-fhir-server'
export const PUBLIC_CLIENT = 'inferno-test-client'
export const BACKEND_CLIENT = 'inferno-backend-services'
/** A copy of the public client the stack adds, whose access tokens expire within seconds. */
export const SHORT_LIVED_CLIENT = 'adversarial-short-lived'
export const SHORT_LIVED_SECONDS = 5
/** Scopes for one resource type, which the stack adds to the public client. */
export const NARROW_SCOPES = ['patient/Observation.rs', 'patient/Observation.read']

/** Patient A and the practitioner its seeded Consent names come from the dev realm; Patient B is added by the stack. */
export const PATIENT_A = { username: 'testuser', patientId: 'test-patient' }
export const PATIENT_B = { username: 'adversarial-patient-b', patientId: 'jonas-berger', password: 'Adv3rsarial!Patient-B' }
export const PRACTITIONER = { username: 'doctor', practitionerId: 'example-practitioner' }
export const CONSENT_A = 'seed-consent-test-patient'

/** Every env var the stack hands the suite; absent ones mean the suite skips. */
export interface StackEnv {
  nodes: string[]
  publicUrl: string
  keycloakUrl: string
  /** The FHIR server's container, which the upstream-failure suite stops. */
  hapiContainer: string
}

const NODES_ENV = 'ADVERSARIAL_NODES'

export function stackEnv(): StackEnv | null {
  const nodes = (process.env[NODES_ENV] ?? '').split(',').map((n) => n.trim()).filter(Boolean)
  const publicUrl = process.env.ADVERSARIAL_PUBLIC_URL
  const keycloakUrl = process.env.ADVERSARIAL_KEYCLOAK_URL
  if (nodes.length < 2 || !publicUrl || !keycloakUrl) return null
  return { nodes, publicUrl, keycloakUrl, hapiContainer: process.env.ADVERSARIAL_HAPI_CONTAINER ?? '' }
}

/** The stack the suite runs against; only called inside tests, which skip without one. */
export function requireStack(env: StackEnv | null): StackEnv {
  if (!env) throw new Error('ADVERSARIAL_NODES, ADVERSARIAL_PUBLIC_URL and ADVERSARIAL_KEYCLOAK_URL are not set; run bun run test:adversarial')
  return env
}

export interface Credentials {
  username: string
  password: string
}

/** Sign-in for a user the realm export seeds. */
export function seeded(user: { username: string }): Credentials {
  return { username: user.username, password: realmPassword(user.username) }
}

export function stackEnvVars(env: StackEnv): Record<string, string> {
  return {
    [NODES_ENV]: env.nodes.join(','),
    ADVERSARIAL_PUBLIC_URL: env.publicUrl,
    ADVERSARIAL_KEYCLOAK_URL: env.keycloakUrl,
    ADVERSARIAL_HAPI_CONTAINER: env.hapiContainer,
  }
}

/** A seeded user's password, read from the realm export the stack imports. */
export function realmPassword(username: string): string {
  const user = readRealmExport(DEV_REALM_EXPORT_PATH).users?.find((u) => u.username === username)
  const credential = user?.credentials?.find((c) => isRecord(c) && c.type === 'password')
  const value = isRecord(credential) ? optionalString(credential.value) : undefined
  if (!value) throw new Error(`${username} has no password in ${DEV_REALM_EXPORT_PATH}`)
  return value
}

export interface PrivateJwk {
  kid: string
  jwk: Record<string, unknown>
}

/** The backend-services client's signing key, the one the compliance suite uses. */
export function backendClientKey(): PrivateJwk {
  const jwks: unknown = JSON.parse(readFileSync(join(REPO_ROOT, 'testing', 'dev', 'backend-services-private-jwks.json'), 'utf8'))
  const key = isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys.find(isRecord) : undefined
  const kid = key ? optionalString(key.kid) : undefined
  if (!key || !kid) throw new Error('testing/dev/backend-services-private-jwks.json holds no key with a kid')
  return { kid, jwk: key }
}
