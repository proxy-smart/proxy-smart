// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { createTokenExchange } from '../src/lib/token-exchange-client'
import { ConfigurationError } from '../src/lib/admin-utils'

const FHIR = 'https://proxy.example/proxy-smart-backend/hapi/R4'
const BILLING = 'https://viewer.example/api/billing'

async function withKeycloak(answer: (form: URLSearchParams) => { status: number; body: object }, run: (tokenUrl: string, forms: URLSearchParams[]) => Promise<void>) {
  const forms: URLSearchParams[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = new URLSearchParams(await req.text())
      forms.push(form)
      const { status, body } = answer(form)
      return Response.json(body, { status })
    },
  })
  try {
    await run(`http://localhost:${server.port}/token`, forms)
  } finally {
    await server.stop(true)
  }
}

const exchangeAs = (tokenUrl: string, nowSeconds = () => 1_000) => createTokenExchange({
  label: 'resource',
  clientId: () => FHIR,
  readSecret: async () => 's3cret',
  tokenUrl: () => tokenUrl,
  nowSeconds,
})

describe('createTokenExchange', () => {
  it('asks Keycloak as the exchange client for the named audience', () => withKeycloak(
    () => ({ status: 200, body: { access_token: 'billing-token', expires_in: 300 } }),
    async (tokenUrl, forms) => {
      const fetched = await exchangeAs(tokenUrl).exchange('fhir-token', { audience: BILLING })

      expect(fetched.token).toBe('billing-token')
      expect(forms[0]?.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange')
      expect(forms[0]?.get('client_id')).toBe(FHIR)
      expect(forms[0]?.get('subject_token')).toBe('fhir-token')
      expect(forms[0]?.get('audience')).toBe(BILLING)
    },
  ))

  it('never lets the exchanged token outlive its subject', () => withKeycloak(
    () => ({ status: 200, body: { access_token: 'billing-token', expires_in: 300 } }),
    async (tokenUrl) => {
      const fetched = await exchangeAs(tokenUrl, () => 1_000).exchange('fhir-token', { audience: BILLING, subjectExp: 1_060 })
      expect(fetched.expiresInSeconds).toBe(60)
    },
  ))

  it('names the exchange when Keycloak refuses it', () => withKeycloak(
    () => ({ status: 400, body: { error: 'invalid_request', error_description: 'Standard token exchange is not enabled' } }),
    async (tokenUrl) => {
      await expect(exchangeAs(tokenUrl).exchange('fhir-token', { audience: BILLING })).rejects.toBeInstanceOf(ConfigurationError)
    },
  ))
})
