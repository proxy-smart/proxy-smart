// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export interface TraceIds {
  traceId: string
  spanId: string
}

let source: (() => TraceIds | undefined) | null = null

/** Set by the tracing runtime while it runs, so the logger stays free of any tracing dependency. */
export function setTraceIdSource(next: (() => TraceIds | undefined) | null): void {
  source = next
}

export function activeTraceIds(): TraceIds | undefined {
  return source?.()
}
