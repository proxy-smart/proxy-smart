// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export const STAGES = ['alpha', 'beta', 'RELEASE'] as const
export type Stage = (typeof STAGES)[number]

export interface StampedVersion {
  base: string
  stage: Stage
  sha: string
}

const STAMPED = /^(\d+\.\d+\.\d+)-([A-Za-z]+)\.\d{12}\.([0-9a-f]+)$/

export function isStage(value: string): value is Stage {
  return STAGES.some(stage => stage === value)
}

/** The parts of a version `release-version.ts` stamped, null for any other. */
export function parseStampedVersion(version: string): StampedVersion | null {
  const [, base, stage, sha] = STAMPED.exec(version) ?? []
  return base && stage && sha && isStage(stage) ? { base, stage, sha } : null
}
