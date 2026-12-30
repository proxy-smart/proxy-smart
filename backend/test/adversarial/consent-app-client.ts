// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isRecord } from '@proxy-smart/guards'
import { getProxySmartTaskInputVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ProxySmartTaskInputVS'
import { SHARED_SYNC_INTERVAL_MS } from '../../src/lib/cache/pg-expiring-table'
import { ACCESS_REQUEST_TASK } from '../../src/lib/consent/consent-app-access'
import { adminToken, elapsedUntil, send, tokensFrom, type Tokens } from './client'
import { exchangeCode, launchInto, signIn, type AppRedirect } from './browser'
import { PRACTITIONER, seeded, type StackEnv } from './fixtures'
import { DOCTOR } from './consent-client'

/** The consent management app as the realm registers it, with a redirect URI it lists. */
export const CONSENT_APP = { clientId: 'consent-app', redirectUri: 'http://localhost:5174/callback' }
const SETTLE_MS = 2 * SHARED_SYNC_INTERVAL_MS + 1_500
const CONFIG_PATH = '/admin/consent/config'

/** A practitioner's request to reach a patient's record, shaped as the consent app files it. */
export function accessRequest(patientId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resourceType: 'Task', status: 'requested', intent: 'order', code: { coding: [ACCESS_REQUEST_TASK] },
    for: { reference: `Patient/${patientId}` }, requester: DOCTOR, authoredOn: new Date().toISOString(),
    input: [{ type: { coding: [{ ...getProxySmartTaskInputVSConcept('resource-types') }] }, valueString: 'Observation,Condition' }],
    ...extra,
  }
}

/** Saves consent settings on node 1 and waits until every node applies them; the returned function puts back what was there. */
export async function consentSettings(env: StackEnv, change: Record<string, unknown>): Promise<() => Promise<void>> {
  const token = await adminToken(env, env.nodes[0])
  const read = async (node: string) => {
    const res = await send(`${node}${CONFIG_PATH}`, { headers: { authorization: `Bearer ${token}` } })
    const settings = isRecord(res.body) ? res.body.config : undefined
    if (!isRecord(settings)) throw new Error(`reading the consent settings answered ${res.status}`)
    return settings
  }
  const save = async (settings: Record<string, unknown>) => {
    const res = await send(`${env.nodes[0]}${CONFIG_PATH}`, {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(settings),
    })
    if (res.status !== 200) throw new Error(`saving the consent settings answered ${res.status}: ${res.text.slice(0, 300)}`)
    for (const node of env.nodes) {
      await elapsedUntil(async () => {
        const applied = await read(node)
        return Object.entries(settings).every(([key, value]) => JSON.stringify(applied[key] ?? null) === JSON.stringify(value ?? null))
      }, SETTLE_MS)
    }
  }
  const before = await read(env.nodes[0])
  await save({ ...before, ...change })
  return () => save({ ...before, appClientId: before.appClientId ?? null })
}

/** The practitioner signed in to the consent app on one node, stopped at the picker when the scopes ask for a patient. */
export function consentAppSignIn(env: StackEnv, node: string, scope: string): Promise<AppRedirect> {
  return signIn(env, node, seeded(PRACTITIONER), { scope, clientId: CONSENT_APP.clientId, redirectUri: CONSENT_APP.redirectUri })
}

/** A consent app token for the practitioner: launched into `patient` through the picker, or with no patient for user scopes. */
export async function consentAppToken(env: StackEnv, node: string, scope: string, patient?: string): Promise<Tokens> {
  const grant = await consentAppSignIn(env, node, scope)
  return tokensFrom(patient ? await launchInto(node, grant, patient) : await exchangeCode(node, grant))
}
