// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { join } from 'path'
import type KcAdminClient from '@keycloak/keycloak-admin-client'
import { isRecord } from '@proxy-smart/guards'
import { DEV_REALM_EXPORT_PATH, readRealmExport } from '../helpers/realm-exports'
import { CROWD, LINKED_A, LINKED_B, REQUESTED_B, ORTHANC_USER, PATIENT_B, PATIENT_C, RELATIVE_OF_A, REPO_ROOT, STUDY_B, TENANT, TENANT_ONLY_USER, UNLINKED_DEVICE, seedBundle, seededStudyUid } from './fixtures'

export const orthancAuthorization = (): string => `Basic ${Buffer.from(`${ORTHANC_USER.username}:${ORTHANC_USER.password}`).toString('base64')}`

/** The seed without its Consents and with the linked records, so nothing a patient agreed to on the first server exists on the second. */
export async function seedSecondFhir(baseUrl: string): Promise<void> {
  const bundle = seedBundle()
  const seeded: unknown[] = Array.isArray(bundle.entry) ? bundle.entry : []
  const entry = seeded.filter((item) => !(isRecord(item) && isRecord(item.resource) && item.resource.resourceType === 'Consent'))
  const linked = [LINKED_A, ...LINKED_B, REQUESTED_B, UNLINKED_DEVICE].map((resource) => ({ resource, request: { method: 'PUT', url: `${resource.resourceType}/${resource.id}` } }))
  const res = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify({ ...bundle, entry: [...entry, ...linked] }) })
  if (!res.ok) throw new Error(`seeding the second FHIR server answered ${res.status}: ${(await res.text()).slice(0, 500)}`)
}

/** On the first server: Patient C and the crowd, with no Consent, so nobody but each of them reaches their record, and Patient A's relative. */
export async function seedAddedRecords(baseUrl: string): Promise<void> {
  for (const resource of [PATIENT_C, ...CROWD, RELATIVE_OF_A]) {
    const reference = `${resource.resourceType}/${resource.id}`
    const res = await fetch(`${baseUrl}/${reference}`, { method: 'PUT', headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify(resource) })
    if (!res.ok) throw new Error(`seeding ${reference} answered ${res.status}: ${(await res.text()).slice(0, 500)}`)
  }
}

/** Uploads the committed instances with the seed script the other stacks use, then checks Patient B's study is there. */
export async function seedDicom(orthancUrl: string): Promise<void> {
  const run = Bun.spawnSync(['bash', join(REPO_ROOT, 'scripts', 'seed', 'seed-dicom.sh'), orthancUrl], {
    env: { ...process.env, ORTHANC_USERNAME: ORTHANC_USER.username, ORTHANC_PASSWORD: ORTHANC_USER.password },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (run.exitCode !== 0) throw new Error(`seed-dicom.sh failed:\n${run.stdout.toString()}${run.stderr.toString()}`)
  const study = seededStudyUid(STUDY_B)
  const found = await fetch(`${orthancUrl}/dicom-web/studies?StudyInstanceUID=${study}`, { headers: { authorization: orthancAuthorization(), accept: 'application/dicom+json' } })
  const body: unknown = found.ok ? await found.json() : null
  if (!Array.isArray(body) || body.length !== 1) throw new Error(`Orthanc does not hold ${STUDY_B} (${study}) after seeding: ${found.status}\n${run.stdout.toString()}`)
}

/** The tenant realm, imported from the dev realm export under another name, and a user only it has. */
export async function seedTenantRealm(admin: KcAdminClient, keycloakUrl: string): Promise<void> {
  admin.setConfig({ realmName: 'master' })
  if (!(await admin.realms.find()).some((realm) => realm.realm === TENANT.realm)) {
    const res = await fetch(`${keycloakUrl}/admin/realms`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await admin.getAccessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...readRealmExport(DEV_REALM_EXPORT_PATH), realm: TENANT.realm, displayName: 'Adversarial tenant' }),
    })
    if (!res.ok) throw new Error(`importing the tenant realm answered ${res.status}: ${(await res.text()).slice(0, 500)}`)
  }
  admin.setConfig({ realmName: TENANT.realm })
  if ((await admin.users.find({ username: TENANT_ONLY_USER.username, exact: true })).length > 0) return
  await admin.users.create({
    username: TENANT_ONLY_USER.username,
    enabled: true,
    emailVerified: true,
    email: `${TENANT_ONLY_USER.username}@example.org`,
    firstName: 'Adversarial',
    lastName: 'Tenant Only',
    attributes: { fhirUser: [`Patient/${PATIENT_B.patientId}`] },
    credentials: [{ type: 'password', value: TENANT_ONLY_USER.password, temporary: false }],
  })
}
