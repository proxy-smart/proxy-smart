// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { decryptSHLFile } from 'kill-the-clipboard'
import { isRecord, optionalString, parseJson } from '@proxy-smart/guards'
import { SHL_CONSENT_IDENTIFIER_SYSTEM } from '../../src/lib/consent/share-consent-terms'
import { fhir, type FhirInit, type HttpResult } from './client'
import type { StackEnv } from './fixtures'

export interface ShareLink {
  url: string
  key: string
  id: string
  expiresAt: number
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' }

/** POST /api/shl as the caller this token speaks for. */
export function mintShare(env: StackEnv, node: string, token: string, body: Record<string, unknown> = {}): Promise<HttpResult> {
  return fhir(env, node, token, `${env.publicUrl}/api/shl`, { body: { expiresInMinutes: 10, ...body }, headers: JSON_HEADERS })
}

/** The link a mint answered with, decoded from its shlink payload. */
export function shareLinkOf(res: HttpResult): ShareLink {
  const payload = isRecord(res.body) ? optionalString(res.body.shlinkPayload) : undefined
  const decoded = payload ? parseJson(Buffer.from(payload, 'base64url').toString('utf8')) : undefined
  const url = isRecord(decoded) ? optionalString(decoded.url) : undefined
  const key = isRecord(decoded) ? optionalString(decoded.key) : undefined
  const expiresAt = Date.parse(isRecord(res.body) ? optionalString(res.body.expiresAt) ?? '' : '')
  if (res.status !== 200 || !url || !key || Number.isNaN(expiresAt)) throw new Error(`minting a share answered ${res.status}: ${res.text.slice(0, 300)}`)
  return { url, key, id: new URL(url).pathname.split('/').pop() ?? '', expiresAt }
}

export async function mintedShare(env: StackEnv, node: string, token: string, body: Record<string, unknown> = {}): Promise<ShareLink> {
  return shareLinkOf(await mintShare(env, node, token, body))
}

/** The manifest request a holder of the link sends. */
export function openShare(env: StackEnv, node: string, link: ShareLink, body: Record<string, unknown> = {}): Promise<HttpResult> {
  return fhir(env, node, '', link.url, { body: { recipient: 'adversarial suite', ...body }, headers: JSON_HEADERS })
}

export interface AccessDocument {
  token: string
  patient: string
}

/** The opaque session token and patient inside the manifest's encrypted access document. */
export async function accessDocument(env: StackEnv, node: string, link: ShareLink, body: Record<string, unknown> = {}): Promise<AccessDocument> {
  const res = await openShare(env, node, link, body)
  const files = isRecord(res.body) && Array.isArray(res.body.files) ? res.body.files : []
  const embedded = isRecord(files[0]) ? optionalString(files[0].embedded) : undefined
  if (res.status !== 200 || !embedded) throw new Error(`the manifest answered ${res.status}: ${res.text.slice(0, 300)}`)
  const document = parseJson((await decryptSHLFile({ jwe: embedded, key: link.key })).content)
  const token = isRecord(document) ? optionalString(document.access_token) : undefined
  const patient = isRecord(document) ? optionalString(document.patient) : undefined
  if (!token || !patient) throw new Error('the access document carries no access_token or patient')
  return { token, patient }
}

export async function sessionToken(env: StackEnv, node: string, link: ShareLink, body: Record<string, unknown> = {}): Promise<string> {
  return (await accessDocument(env, node, link, body)).token
}

/** A FHIR request through the share proxy, with the session token as bearer; a body goes as JSON, which the route parses. */
export function shareFhir(env: StackEnv, node: string, token: string, path: string, init: FhirInit = {}): Promise<HttpResult> {
  return fhir(env, node, token, `${env.publicUrl}/api/shl/fhir/${path}`, { ...init, headers: { 'content-type': 'application/json', ...init.headers } })
}

export function attest(env: StackEnv, node: string, token: string, name = 'Adversarial Recipient'): Promise<HttpResult> {
  return fhir(env, node, token, `${env.publicUrl}/api/shl/attest`, { body: { name, signature: 'data:image/png;base64,AAAA' }, headers: JSON_HEADERS })
}

/** The search that finds a share's Consent by its session identifier. */
export const shareConsentQuery = (link: ShareLink) => `Consent?identifier=${encodeURIComponent(`${SHL_CONSENT_IDENTIFIER_SYSTEM}|${link.id}`)}`
