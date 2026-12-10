// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, test } from 'bun:test'
import { EXTENSION_API_VERSION, isProxySmartExtension } from './index'

const extension = { name: 'example', apiVersion: EXTENSION_API_VERSION, register: () => {} }

describe('isProxySmartExtension', () => {
  test('accepts a module default export with a name, an API version and register, started optional', () => {
    expect(isProxySmartExtension(extension)).toBe(true)
    expect(isProxySmartExtension({ ...extension, started: async () => {} })).toBe(true)
  })

  test.each([
    ['nothing', undefined],
    ['a function', () => {}],
    ['a missing name', { apiVersion: 1, register: () => {} }],
    ['an API version given as text', { ...extension, apiVersion: '1' }],
    ['register that is not a function', { ...extension, register: true }],
    ['started that is not a function', { ...extension, started: 'later' }],
  ])('refuses %s', (_case, value) => {
    expect(isProxySmartExtension(value)).toBe(false)
  })
})
