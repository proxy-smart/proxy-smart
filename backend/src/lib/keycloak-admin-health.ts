// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { config } from '@/config'
import { logger } from './logger'
import { errorResponseStatus } from './type-guards'

/** ok: Keycloak answered with the token accepted. rejected: the credential or its token was refused. */
export type AdminApiState = 'ok' | 'rejected' | 'unreachable'

/** token: client_credentials refused. admin-api: the token was issued but the Admin API answered 401. */
export type AdminApiStage = 'token' | 'admin-api'

export interface AdminApiOutcome {
  state: AdminApiState
  stage: AdminApiStage
  at: number
  httpStatus?: number
}

/** Keycloak 26.8 checks Admin API tokens for its audience, which only the kc-admin-api client scope adds. */
export const ADMIN_API_AUDIENCE_HINT =
  'Keycloak 26.8+ accepts Admin API tokens only from clients holding the kc-admin-api client scope'

export function adminApiReason(outcome: AdminApiOutcome): string | undefined {
  if (outcome.state === 'unreachable') return 'admin API unreachable from the backend'
  if (outcome.state === 'ok') return undefined
  return outcome.stage === 'token'
    ? `Keycloak refuses the service account credentials (HTTP ${outcome.httpStatus ?? 'error'})`
    : 'admin API rejects the service account token (missing kc-admin-api client scope?)'
}

/** What a failed Admin API call says about the service account: only a 401 rejects it, any other answer proves the token. */
export function adminApiStateOf(error: unknown): AdminApiState {
  const status = errorResponseStatus(error)
  if (status === undefined) return 'unreachable'
  return status === 401 ? 'rejected' : 'ok'
}

/** The last Admin API outcome of the backend's service account; logs each change into and out of rejection once. */
export class AdminApiHealth {
  private last: AdminApiOutcome | null = null

  constructor(private readonly clientId: () => string | null | undefined = () => undefined) {}

  record(state: AdminApiState, stage: AdminApiStage = 'admin-api', httpStatus?: number): void {
    const previous = this.last?.state
    this.last = { state, stage, at: Date.now(), httpStatus }
    const client = this.clientId() ?? 'the admin client'

    if (state === 'rejected' && previous !== 'rejected') {
      logger.keycloak.error(
        stage === 'token'
          ? `Keycloak refuses the client credentials of ${client}; check KEYCLOAK_ADMIN_CLIENT_ID and KEYCLOAK_ADMIN_CLIENT_SECRET`
          : `Keycloak Admin API rejects the token of ${client} (HTTP 401). ${ADMIN_API_AUDIENCE_HINT}: assign it to ${client} as a default client scope`,
        { httpStatus },
      )
    } else if (state === 'ok' && previous === 'rejected') {
      logger.keycloak.info(`Keycloak Admin API accepts the token of ${client} again`)
    }
  }

  outcome(): AdminApiOutcome | null {
    return this.last
  }

  reset(): void {
    this.last = null
  }
}

export const adminApiHealth = new AdminApiHealth(() => config.keycloak.adminClientId)
