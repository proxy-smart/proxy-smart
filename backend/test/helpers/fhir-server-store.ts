// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { mock } from 'bun:test'

const real = await import('../../src/lib/fhir-server-store')

/** Replaces the FHIR server store for a route test; what it does not override stays the real export, so a new export breaks no test. */
export function mockFhirServerStore(overrides: Record<string, unknown>): void {
  mock.module('@/lib/fhir-server-store', () => ({ ...real, ...overrides }))
}
