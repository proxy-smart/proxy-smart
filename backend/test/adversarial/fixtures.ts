// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { join } from 'path'
import { readFileSync } from 'fs'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { DEV_REALM_EXPORT_PATH, readRealmExport } from '../helpers/realm-exports'
import { dicomStudyUidsOf } from '../../src/lib/dicom-uid'

export const REPO_ROOT = join(import.meta.dir, '..', '..', '..')
export const REALM = 'proxy-smart'
export const FHIR_SERVER = 'hapi-fhir-server'
export const PUBLIC_CLIENT = 'inferno-test-client'
export const BACKEND_CLIENT = 'inferno-backend-services'
/** A copy of the public client the stack adds, whose access tokens expire within seconds. */
export const SHORT_LIVED_CLIENT = 'adversarial-short-lived'
export const SHORT_LIVED_SECONDS = 5
/** The launch URL the short-lived client registers, which a launch Task names to open it. */
export const TASK_APP_URL = 'http://localhost:4567/adversarial/launch'
/** Scopes for one resource type, which the stack adds to the public client. */
export const NARROW_SCOPES = ['patient/Observation.rs', 'patient/Observation.read']
export const LABORATORY_SCOPE = 'patient/Observation.rs?category=http://terminology.hl7.org/CodeSystem/observation-category|laboratory'
export const ADMIN_SERVICE = { id: 'admin-service', secret: 'admin-service-secret' }
export const APP_STATE_CODE = { system: 'https://adversarial.example.org', code: 'prefs' }
export const APP_STATE_ATTRIBUTES = { app_state_codes: JSON.stringify([`${APP_STATE_CODE.system}|${APP_STATE_CODE.code}`]) }

/** Patient A and the practitioner its seeded Consent names come from the dev realm; Patient B is added by the stack. */
export const PATIENT_A = { username: 'testuser', patientId: 'test-patient' }
export const PATIENT_B = { username: 'adversarial-patient-b', patientId: 'jonas-berger', password: 'Adv3rsarial!Patient-B' }
export const PRACTITIONER = { username: 'doctor', practitionerId: 'example-practitioner' }
export const MRN_TYPE = { system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }
/** A patient the stack adds with no Consent and no records, whom practitioners may only ask for access. */
export const PATIENT_C = {
  resourceType: 'Patient', id: 'adversarial-patient-c', gender: 'female', birthDate: '1961-03-14',
  name: [{ family: 'Adversarial', given: ['Unconsented'] }],
  identifier: [
    { type: { coding: [MRN_TYPE] }, system: 'https://adversarial.example/mrn', value: 'ADV-MRN-0003' },
    { system: 'https://adversarial.example/insurance', value: 'ADV-INSURANCE-0003' },
  ],
  telecom: [{ system: 'phone', value: '+1-555-0100-003' }],
  address: [{ line: ['3 Adversarial Way'], city: 'Springfield' }],
}
/** More patients sharing one name and birth date than a consent app lookup may answer with. */
export const CROWD = Array.from({ length: 11 }, (_, i) => ({
  resourceType: 'Patient', id: `adversarial-crowd-${i}`, gender: 'unknown', birthDate: '1970-01-01', name: [{ family: 'Crowd', given: [`Member${i}`] }],
}))
/** A relative the stack adds, who may act for Patient A once she consents. */
export const RELATIVE_OF_A = { resourceType: 'RelatedPerson', id: 'adversarial-relative-a', active: true, patient: { reference: `Patient/${PATIENT_A.patientId}` } }
export const CARER = { username: 'adversarial-carer', password: 'Adv3rsarial!Carer' }
export const CONSENT_A = 'seed-consent-test-patient'
/** A seeded record in Patient A's chart that she did not add, and two of Patient B's. */
export const A_RECORD = 'Observation/ai-nodule-rll'
export const B_OBSERVATION = 'Observation/max-bp-latest'
export const B_ENCOUNTER = 'Encounter/max-annual-checkup'

/** A minimal Observation in a patient's chart, its code text marking what a test wrote. */
export function observationIn(patientId: string, marker: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { resourceType: 'Observation', status: 'final', code: { text: marker }, subject: { reference: `Patient/${patientId}` }, ...extra }
}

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

/** The second FHIR server runs the same software, so it gets the suffixed id; the stack seeds it without Consents. */
export const SECOND_FHIR_SERVER = 'hapi-fhir-server-1'
/** The DICOM server the nodes configure from DICOMWEB_BASE_URL. */
export const DICOM_SERVER = 'env-default'
/** ImagingStudy search-only and read-only scopes, which the stack adds to the public client. */
export const IMAGING_SCOPES = ['patient/ImagingStudy.s', 'patient/ImagingStudy.r']
export const ORTHANC_USER = { username: 'orthanc', password: 'adversarial-orthanc' }
/** Patient B's seeded study, whose instances the stack uploads; Patient A's is declared without instances. */
export const STUDY_B = 'max-ct-chest'
export const STUDY_A = 'test-ct-chest-lidc'

export const LINKED_A = { resourceType: 'Task', id: 'adversarial-task-a', status: 'requested', intent: 'order', for: { reference: `Patient/${PATIENT_A.patientId}` } }
export const LINKED_B = [
  { resourceType: 'Task', id: 'adversarial-task-b', status: 'requested', intent: 'order', for: { reference: `Patient/${PATIENT_B.patientId}` } },
  { resourceType: 'Device', id: 'adversarial-device-b', serialNumber: 'ADV-DEVICE-B-7731', patient: { reference: `Patient/${PATIENT_B.patientId}` } },
  { resourceType: 'Contract', id: 'adversarial-contract-b', status: 'executed', subject: [{ reference: `Patient/${PATIENT_B.patientId}` }] },
]
/** A Task for Patient B that the seeded practitioner asked for: theirs to read without her consent. */
export const REQUESTED_B = {
  resourceType: 'Task', id: 'adversarial-task-b-requested', status: 'requested', intent: 'order',
  for: { reference: `Patient/${PATIENT_B.patientId}` }, requester: { reference: `Practitioner/${PRACTITIONER.practitionerId}` },
}
export const UNLINKED_DEVICE = { resourceType: 'Device', id: 'adversarial-device-shared', serialNumber: 'ADV-DEVICE-SHARED' }

/** A second realm imported from the dev realm export, served on the nodes under another host name. */
export const TENANT = { realm: 'adversarial-tenant', host: '127.0.0.1' }
/** A user only the tenant realm has. */
export const TENANT_ONLY_USER = { username: 'adversarial-tenant-only', password: 'Adv3rsarial!Tenant-Only' }

export function seedBundle(): Record<string, unknown> {
  const bundle: unknown = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', 'seed', 'fhir-seed-bundle.json'), 'utf8'))
  if (!isRecord(bundle)) throw new Error('scripts/seed/fhir-seed-bundle.json is not a Bundle')
  return bundle
}

/** The Study Instance UID a seeded ImagingStudy names. */
export function seededStudyUid(imagingStudyId: string): string {
  const { entry } = seedBundle()
  const resource = (Array.isArray(entry) ? entry : []).map((item) => (isRecord(item) ? item.resource : undefined))
    .find((r) => isRecord(r) && r.resourceType === 'ImagingStudy' && r.id === imagingStudyId)
  const [uid] = dicomStudyUidsOf(resource)
  if (!uid) throw new Error(`the seed bundle holds no ImagingStudy ${imagingStudyId} with a DICOM study UID`)
  return uid
}

/** The same node reached under the tenant's host name. */
export function onTenant(node: string): string {
  const url = new URL(node)
  url.hostname = TENANT.host
  return url.origin
}
