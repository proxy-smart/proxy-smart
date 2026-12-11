// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { createLogger, LogLevel } from '../src/lib/logger'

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
