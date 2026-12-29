// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Consent, ConsentProvision, Reference } from 'fhir/r4'
import { isRecord, optionalString } from '@proxy-smart/guards'
import { action, actor, consent } from '../helpers/consent-pcf-fixtures'
import { elapsedUntil, fhir, patientManifest, userToken, type HttpResult, type RecordManifest, type Tokens } from './client'
import { PATIENT_A, PATIENT_B, PRACTITIONER, seeded, type StackEnv } from './fixtures'

export const DOCTOR: Reference = { reference: `Practitioner/${PRACTITIONER.practitionerId}` }

/** A Consent of this patient, as the patient writes it: no id, the patient its performer. */
export function patientConsent(patientId: string, provision: ConsentProvision, extra: Partial<Consent> = {}): Consent {
  const { id: _id, ...body } = consent('new', provision)
  const patient = { reference: `Patient/${patientId}` }
  return { ...body, patient, performer: [patient], dateTime: new Date().toISOString(), ...extra }
}

/** PCF's grant: a base deny to the recipient, with the exceptions it allows. */
export const grant = (recipient: Reference, exceptions: ConsentProvision[], base: Partial<ConsentProvision> = {}): ConsentProvision => ({
  type: 'deny', actor: [actor('IRCP', recipient)], provision: exceptions, ...base,
})

export const permitAccess = (extra: Partial<ConsentProvision> = {}): ConsentProvision => ({ type: 'permit', action: [action('access')], ...extra })

export function createdId(res: HttpResult): string {
  const id = isRecord(res.body) ? optionalString(res.body.id) : undefined
  if (res.status !== 201 || !id) throw new Error(`the write answered ${res.status}: ${res.text.slice(0, 300)}`)
  return id
}

/** Whether a transaction or batch answer created any resource. */
export function createdAny(res: HttpResult): boolean {
  if (res.status === 201) return true
  if (!isRecord(res.body) || !Array.isArray(res.body.entry)) return false
  return res.body.entry.some((entry) => isRecord(entry) && isRecord(entry.response) && String(entry.response.status).startsWith('201'))
}

/** The Consents one patient writes during a suite, taken back at its end. */
export class ConsentLedger {
  /** Each Consent written, with the status it is left in where the server refuses to delete it. */
  private readonly written = new Map<string, Consent['status']>()

  constructor(private readonly env: StackEnv, private readonly token: () => string) {}

  /** A write that may be refused; a Consent it creates is still taken back. */
  async attempt(node: string, body: Consent, leftAs: Consent['status'] = 'inactive'): Promise<HttpResult> {
    const res = await fhir(this.env, node, this.token(), 'Consent', { body })
    if (res.status === 201) this.written.set(createdId(res), leftAs)
    return res
  }

  async write(node: string, body: Consent, leftAs: Consent['status'] = 'inactive'): Promise<string> {
    const res = await this.attempt(node, body, leftAs)
    return createdId(res)
  }

  async read(node: string, id: string): Promise<Record<string, unknown>> {
    const res = await fhir(this.env, node, this.token(), `Consent/${id}`)
    if (res.status !== 200 || !isRecord(res.body)) throw new Error(`Consent/${id} answered ${res.status}`)
    return res.body
  }

  async setStatus(node: string, id: string, status: Consent['status']): Promise<HttpResult> {
    return fhir(this.env, node, this.token(), `Consent/${id}`, { method: 'PUT', body: { ...(await this.read(node, id)), status } })
  }

  /** Deleted, or withdrawn where the server keeps it for the Provenance naming it. */
  async retire(node: string, id: string): Promise<void> {
    const leftAs = this.written.get(id) ?? 'inactive'
    const removed = await fhir(this.env, node, this.token(), `Consent/${id}`, { method: 'DELETE' })
    if (removed.status >= 300) await this.setStatus(node, id, leftAs)
    this.written.delete(id)
  }

  async retireAll(node: string): Promise<void> {
    for (const id of [...this.written.keys()]) await this.retire(node, id)
  }
}

/** Waits until a request answers with this status on every node, as a Consent change reaches them. */
export async function settlesTo(nodes: readonly string[], status: number, statusOn: (node: string) => Promise<number>, boundMs: number): Promise<number> {
  let slowest = 0
  for (const node of nodes) slowest = Math.max(slowest, await elapsedUntil(async () => (await statusOn(node)) === status, boundMs))
  return slowest
}

/** Both patients, the practitioner reading and writing, Patient B's chart and a ledger per patient, signed in on one node. */
export interface ConsentCast {
  patientA: Tokens
  patientB: Tokens
  doctor: Tokens
  doctorWriter: Tokens
  manifestB: RecordManifest
  ledgerA: ConsentLedger
  ledgerB: ConsentLedger
}

export async function consentCast(env: StackEnv, node: string): Promise<ConsentCast> {
  const manifestB = await patientManifest(env, PATIENT_B, PATIENT_B.patientId)
  const patientA = await userToken(env, node, seeded(PATIENT_A), 'openid fhirUser patient/*.*')
  const patientB = await userToken(env, node, PATIENT_B, 'openid fhirUser patient/*.*')
  return {
    patientA,
    patientB,
    manifestB,
    doctor: await userToken(env, node, seeded(PRACTITIONER), 'openid fhirUser user/*.read'),
    doctorWriter: await userToken(env, node, seeded(PRACTITIONER), 'openid fhirUser user/*.*'),
    ledgerA: new ConsentLedger(env, () => patientA.accessToken),
    ledgerB: new ConsentLedger(env, () => patientB.accessToken),
  }
}
