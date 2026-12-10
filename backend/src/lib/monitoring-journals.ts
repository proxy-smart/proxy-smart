// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { adminAuditLogger } from './admin-audit-logger'
import { authEventsLogger } from './auth-events-logger'
import { consentMetricsLogger } from './consent-metrics-logger'
import { emailEventsLogger } from './email-events-logger'
import { fhirHealthLogger } from './fhir-health-logger'
import { fhirProxyMetricsLogger } from './fhir-proxy-metrics-logger'
import { oauthMetricsLogger } from './oauth-metrics-logger'

/** Loads the current realm's monitoring journals and starts its pollers: FHIR health every 30s, Keycloak email and auth events every 60s. */
export async function startMonitoringJournals(): Promise<void> {
  await oauthMetricsLogger.initialize()
  await consentMetricsLogger.initialize()
  await adminAuditLogger.initialize()
  await fhirHealthLogger.initialize()
  fhirHealthLogger.start()
  await fhirProxyMetricsLogger.initialize()
  await emailEventsLogger.initialize()
  emailEventsLogger.start()
  await authEventsLogger.initialize()
  authEventsLogger.start()
}
