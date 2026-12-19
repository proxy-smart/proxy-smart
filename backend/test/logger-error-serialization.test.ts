// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { createLogger, LogLevel } from '../src/lib/logger'
import { setTraceIdSource } from '../src/lib/tracing/active-trace'

const lines: string[] = []
const spy = spyOn(console, 'error').mockImplementation((line: unknown) => {
  lines.push(String(line))
})

afterEach(() => {
  lines.length = 0
})

describe('an Error logged as data', () => {
  for (const format of ['json', 'pretty'] as const) {
    it(`keeps its message in ${format} output`, () => {
      const logger = createLogger({ format, enableColors: false, level: LogLevel.TRACE, categories: {} })
      const error = Object.assign(new Error('getaddrinfo ENOTFOUND keycloak'), { responseData: { error: 'x' } })
      logger.auth.error('Failed to read client keys for assertion validation', { clientId: 'c', error })
      expect(spy).toHaveBeenCalled()
      expect(lines.join('\n')).toContain('getaddrinfo ENOTFOUND keycloak')
      expect(lines.join('\n')).toContain('responseData')
    })
  }
})

describe('a line logged inside a trace', () => {
  it('carries the trace and span ids', () => {
    setTraceIdSource(() => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }))
    try {
      createLogger({ format: 'json', level: LogLevel.TRACE, categories: {} }).server.error('inside')
    } finally {
      setTraceIdSource(null)
    }
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ message: 'inside', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) })
  })
})
