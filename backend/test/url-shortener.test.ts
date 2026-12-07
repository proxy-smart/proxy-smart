// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterEach, describe, expect, it } from 'bun:test'
import { jsonResponse, stubGlobalFetch } from './helpers/fake-fetch'
import { useTestEnv } from './helpers/test-env'
import { shortenUrl } from '../src/lib/url-shortener'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

describe.serial('shortenUrl', () => {
  describe.serial('without URL_SHORTENER_BASE', () => {
    useTestEnv({ URL_SHORTENER_BASE: undefined, URL_SHORTENER_ENABLED: undefined })
    it('sends the link nowhere', async () => {
      const calls = stubGlobalFetch(() => jsonResponse({ short_url: 'https://short.test/x' }))
      expect(await shortenUrl('https://viewer.test/#shlink:/secret')).toBeNull()
      expect(calls).toEqual([])
    })
  })

  describe.serial('with URL_SHORTENER_BASE', () => {
    useTestEnv({ URL_SHORTENER_BASE: 'https://go.hospital.example', URL_SHORTENER_ENABLED: undefined })
    it('asks that shortener', async () => {
      const calls = stubGlobalFetch(() => jsonResponse({ short_url: 'https://go.hospital.example/x' }))
      expect(await shortenUrl('https://viewer.test/#shlink:/secret')).toBe('https://go.hospital.example/x')
      expect(calls.map((c) => c.url)).toEqual(['https://go.hospital.example/api/shorten'])
    })
  })

  describe.serial('switched off', () => {
    useTestEnv({ URL_SHORTENER_BASE: 'https://go.hospital.example', URL_SHORTENER_ENABLED: 'false' })
    it('sends the link nowhere', async () => {
      const calls = stubGlobalFetch(() => jsonResponse({ short_url: 'https://go.hospital.example/x' }))
      expect(await shortenUrl('https://viewer.test/#shlink:/secret')).toBeNull()
      expect(calls).toEqual([])
    })
  })
})
