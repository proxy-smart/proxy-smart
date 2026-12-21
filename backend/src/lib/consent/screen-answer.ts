// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from '../type-guards'

export type ScreenedAnswer = { status: number; body: unknown }

/** Whether a record, held in this patient's chart, must come out of the answer. */
export type RefusalTest = (patientId: string, resource: unknown) => boolean

export interface PatientScreen {
  patientsOf: (resource: unknown) => string[]
  refusedAmong: (patientIds: string[], resources: unknown[]) => Promise<RefusalTest | null>
  enforce: boolean
  refusal: ScreenedAnswer
  unverifiable: ScreenedAnswer
  report: (detail: { removed: number; patients: number } | { resourceType: unknown }) => void
}

/** A refusal test that takes out every record of the given patients. */
export function refusesPatients(patientIds: ReadonlySet<string> | null): RefusalTest | null {
  return patientIds && ((patientId) => patientIds.has(patientId))
}

export async function screenAnswer(answer: ScreenedAnswer, screen: PatientScreen): Promise<ScreenedAnswer> {
  const { body } = answer
  if (!isRecord(body) || answer.status >= 300) return answer

  if (body.resourceType === 'Bundle') {
    const entries = Array.isArray(body.entry) ? body.entry : []
    const resources = entries.map((entry) => (isRecord(entry) ? entry.resource : undefined))
    const patientsOf = resources.map((resource) => screen.patientsOf(resource))
    const refuses = await screen.refusedAmong(patientsOf.flat(), resources)
    if (!refuses) return screen.unverifiable
    const refusedBy = patientsOf.map((patients, i) => patients.filter((id) => refuses(id, resources[i])))
    const kept = entries.filter((_, i) => refusedBy[i].length === 0)
    if (kept.length === entries.length) return answer
    screen.report({ removed: entries.length - kept.length, patients: new Set(refusedBy.flat()).size })
    return screen.enforce ? { status: answer.status, body: { ...body, entry: kept } } : answer
  }

  const patients = screen.patientsOf(body)
  if (patients.length === 0) return answer
  const refuses = await screen.refusedAmong(patients, [body])
  if (!refuses) return screen.unverifiable
  if (!patients.some((id) => refuses(id, body))) return answer
  screen.report({ resourceType: body.resourceType })
  return screen.enforce ? screen.refusal : answer
}
