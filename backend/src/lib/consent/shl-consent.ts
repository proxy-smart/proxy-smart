// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * Mirrors each minted SMART Health Link into a `MaxHealthShareConsent`, so shares surface, revoke
 * and audit like every other consent. Revocation flips the Consent to `inactive`; expiry is
 * `provision.period.end`. Writes retry with an idempotent conditional create, and
 * `reconcileShareConsents` repairs any mirror that never landed.
 */
import { type MaxHealthShareConsent, NamingSystemRegistry, validateMaxHealthShareConsent } from '@proxy-smart/consent-fhir'
import { getMaxHealthConsentCategoryVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-MaxHealthConsentCategoryVS'
import { getShareConsentActionVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentActionVS'
import { getShareConsentActorRoleVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentActorRoleVS'
import { getShareConsentDocumentCategoryVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentDocumentCategoryVS'
import { getShareConsentScopeVSConcept } from '@proxy-smart/consent-fhir/valuesets/ValueSet-ShareConsentScopeVS'
import { ValueSetRegistry } from '@max-health-inc/fhir-smart'
import type { Reference } from 'fhir/r4'
import { shlSessionStore, type ShlSession } from '@/lib/shl/session-store'
import { getServiceAccountToken, serviceAccountFhirHeaders, SHL_WRITE_SCOPE } from '@/lib/service-account'
import { getDefaultFhirServerUrl } from '@/lib/fhir-server-store'
import { deploymentIdentity } from '@/lib/capability-identity'
import { getRuntimeBrandConfig, getRuntimeConsentConfig } from '@/lib/runtime-config'
import { invalidateConsent } from '@/lib/consent/consent-invalidation'
import { accessLookupHeaders } from '@/lib/fhir-upstream-query'
import { isFhirConsent } from '@/lib/consent/types'
import { bundleResources } from '@/lib/fhir-bundle'
import { logger } from '@/lib/logger'
import { isRecord, optionalString } from '@/lib/type-guards'
import { upstreamFetch } from '@/lib/upstream-fetch'
import { retryAsync } from '@/lib/resilience/retry'
import { TenantMap } from '../cache/tenant-map'
import { forEachTenant } from '../tenant-resolver'

/** Ties a Consent to its SHL session id; revocation resolves a share by matching it. */
export const SHL_CONSENT_IDENTIFIER_SYSTEM = NamingSystemRegistry.MaxHealthShlSession.MaxHealthShlSessionSystem

/** Marks a Consent as an SHL share, so UIs can filter shares out of the practitioner-consent list. */
const SHARE_CATEGORY_CONCEPT = getMaxHealthConsentCategoryVSConcept('smart-health-link')
export const SHL_CONSENT_CATEGORY_SYSTEM = SHARE_CATEGORY_CONCEPT.system
export const SHL_CONSENT_CATEGORY_CODE = SHARE_CATEGORY_CONCEPT.code

// Revocation propagates within this window: at most one FHIR round-trip per SHL per window.
const REVOCATION_TTL_MS = 30_000
export type ShareConsentStatus = 'standing' | 'revoked' | 'unverifiable'
const revocationCache = new TenantMap<{ status: ShareConsentStatus; at: number }>()

/** `provision.class` for a study-scoped share only; a whole-patient share omits it (empty = all). */
function sharedClasses(session: ShlSession): { system: string; code: string }[] | undefined {
  if (!session.studyInstanceUID) return undefined
  return [{ ...ValueSetRegistry.ResourceTypes.getResourceTypesConcept('ImagingStudy') }]
}

/** Who a share Consent is made with and under what policy: the deployment's organization, as its branding names it. */
export interface ShareConsentIssuer {
  organization: Reference
  policyUri: string
}

export function shareConsentIssuer(): ShareConsentIssuer {
  return { organization: deploymentIdentity(getRuntimeBrandConfig()).custodian, policyUri: getRuntimeConsentConfig().sharePolicyUri }
}

/**
 * The PCF-shaped `MaxHealthShareConsent` mirroring an SHL: a base deny to whoever holds the link, until it expires,
 * with one nested permit stating what the link allows. No I/O and no clock reads beyond the session's timestamps.
 */
export function buildShareConsent(shlId: string, session: ShlSession, issuer: ShareConsentIssuer = shareConsentIssuer()): MaxHealthShareConsent {
  const nowIso = new Date().toISOString()
  const patientRef = `Patient/${session.patientId}`
  const label = session.shl.label?.trim()
  const intended = session.recipientName?.trim()
  const holder = label ? `Any holder of the share link (${label})` : 'Any holder of the share link'
  const recipientDisplay = intended ? `${intended} — ${holder.toLowerCase()}` : holder
  const classes = sharedClasses(session)
  const period = { start: nowIso, end: new Date(session.expiresAt).toISOString() }

  return {
    resourceType: 'Consent',
    status: 'active',
    identifier: [{ system: SHL_CONSENT_IDENTIFIER_SYSTEM, value: shlId }],
    scope: { coding: [{ ...getShareConsentScopeVSConcept('patient-privacy') }] },
    category: [
      { coding: [{ ...getShareConsentDocumentCategoryVSConcept('59284-0') }] },
      { coding: [{ ...SHARE_CATEGORY_CONCEPT }] },
    ],
    patient: { reference: patientRef },
    dateTime: nowIso,
    performer: [{ reference: patientRef }],
    organization: [issuer.organization],
    sourceAttachment: { title: label || SHARE_CATEGORY_CONCEPT.display, creation: nowIso },
    policy: [{ uri: issuer.policyUri }],
    provision: {
      type: 'deny',
      period,
      actor: [{ role: { coding: [{ ...getShareConsentActorRoleVSConcept('IRCP') }] }, reference: { display: recipientDisplay } }],
      provision: [{
        type: 'permit',
        period,
        action: [
          { coding: [{ ...getShareConsentActionVSConcept('access') }] },
          ...(session.writeScope?.dicom ? [{ coding: [{ ...getShareConsentActionVSConcept('collect') }] }] : []),
        ],
        ...(classes ? { class: classes } : {}),
      }],
    },
  }
}

async function lookupShareConsent(shlId: string, fhirServerUrl: string, serviceToken: () => Promise<string>): Promise<ShareConsentStatus> {
  try {
    const token = await serviceToken()
    const query = encodeURIComponent(`${SHL_CONSENT_IDENTIFIER_SYSTEM}|${shlId}`)
    const resp = await upstreamFetch(`${fhirServerUrl}/Consent?identifier=${query}&_count=1`, {
      headers: accessLookupHeaders(`Bearer ${token}`),
    })
    if (!resp.ok) {
      logger.consent.warn('SHL revocation check answered with an error', { shlId, status: resp.status })
      return 'unverifiable'
    }
    const bundle: unknown = await resp.json().catch(() => null)
    if (!isRecord(bundle) || bundle.resourceType !== 'Bundle') return 'unverifiable'
    const [consent] = bundleResources(bundle, isFhirConsent)
    return consent?.status && consent.status !== 'active' ? 'revoked' : 'standing'
  } catch (error) {
    logger.consent.warn('SHL revocation check failed', { shlId, error: error instanceof Error ? error.message : String(error) })
    return 'unverifiable'
  }
}

/** Whether this SHL's Consent still stands; one not mirrored yet stands, and a failed lookup is never remembered. */
export async function shareConsentStatus(
  shlId: string,
  fhirServerUrl: string,
  serviceToken: () => Promise<string> = getServiceAccountToken,
): Promise<ShareConsentStatus> {
  const cached = revocationCache.get(shlId)
  if (cached && Date.now() - cached.at < REVOCATION_TTL_MS) return cached.status
  const status = await lookupShareConsent(shlId, fhirServerUrl, serviceToken)
  if (status !== 'unverifiable') revocationCache.set(shlId, { status, at: Date.now() })
  return status
}

const MIRROR_MAX_ATTEMPTS = 3
const MIRROR_BASE_DELAY_MS = 200
const MIRROR_MAX_DELAY_MS = 2_000

/** One POST attempt. Returns the created id, or throws so the retry loop can back off. */
async function writeShareConsent(shlId: string, consent: MaxHealthShareConsent, fhirServerUrl: string): Promise<string | null> {
  const resp = await upstreamFetch(`${fhirServerUrl}/Consent`, {
    method: 'POST',
    headers: {
      ...(await serviceAccountFhirHeaders(SHL_WRITE_SCOPE)),
      // Idempotent create, so retries and the sweep never write a second Consent.
      'If-None-Exist': `identifier=${SHL_CONSENT_IDENTIFIER_SYSTEM}|${shlId}`,
    },
    body: JSON.stringify(consent),
  })
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '')
    throw new Error(`Consent write ${resp.status}: ${detail.slice(0, 200)}`)
  }
  const created: unknown = await resp.json().catch(() => null)
  return isRecord(created) ? optionalString(created.id) ?? null : null
}

/** Mirror a minted SHL into a Consent, by default with retries; never throws, returns the id or null for the sweep to retry. */
export async function emitShareConsent(shlId: string, session: ShlSession, attempts = MIRROR_MAX_ATTEMPTS): Promise<string | null> {
  const consent = buildShareConsent(shlId, session)

  // Runtime validation too, so profile drift surfaces as a warning.
  try {
    const { errors } = await validateMaxHealthShareConsent(consent)
    if (errors.length) logger.consent.warn('SHL share consent failed profile validation', { shlId, errors })
  } catch (err) {
    logger.consent.debug('SHL share consent validation skipped', { shlId, error: err instanceof Error ? err.message : String(err) })
  }

  const fhirServerUrl = session.fhirServerUrl || (await getDefaultFhirServerUrl())
  if (!fhirServerUrl) {
    logger.consent.warn('SHL share consent not mirrored: no FHIR server is configured', { shlId })
    return null
  }

  try {
    const consentId = await retryAsync(() => writeShareConsent(shlId, consent, fhirServerUrl), {
      attempts,
      baseDelayMs: MIRROR_BASE_DELAY_MS,
      maxDelayMs: MIRROR_MAX_DELAY_MS,
      onRetry: (error, attempt) => logger.consent.debug(`SHL share consent write attempt ${attempt} failed`, {
        shlId,
        error: error instanceof Error ? error.message : String(error),
        willRetry: true,
      }),
    })
    await shlSessionStore.markConsentMirrored(shlId)
    await invalidateConsent(session.patientId)
    logger.consent.info('SHL mirrored to Consent', { shlId, consentId, patientId: session.patientId })
    return consentId
  } catch (error) {
    logger.consent.warn('SHL share consent write failed', {
      shlId,
      error: error instanceof Error ? error.message : String(error),
      willRetry: false,
    })
    return null
  }
}

/** Mirror active SHL sessions whose Consent never landed, one attempt each: the next sweep is the retry. Idempotent. */
export async function reconcileShareConsents(): Promise<void> {
  const pending = await shlSessionStore.listUnmirroredActive(50)
  if (!pending.length) return
  logger.consent.info('SHL consent reconciliation: mirroring pending shares', { count: pending.length })
  for (const { id, session } of pending) {
    await emitShareConsent(id, session, 1)
  }
}

let sweeping: Promise<void> | null = null

/** One reconciliation tick over the deployment's realm and every tenant; skipped while the previous one still runs. */
export function sweepShareConsents(): Promise<void> {
  if (sweeping) {
    logger.consent.debug('SHL consent reconciliation still running, skipping this tick')
    return Promise.resolve()
  }
  const run = forEachTenant(reconcileShareConsents).finally(() => { sweeping = null })
  sweeping = run
  return run
}

let reconcilerTimer: ReturnType<typeof setInterval> | null = null

/** Start the periodic Consent-mirror reconciliation sweep (idempotent to call); it covers the deployment's realm and every tenant. */
export function startShareConsentReconciler(intervalMs = 5 * 60_000): void {
  if (reconcilerTimer) return
  reconcilerTimer = setInterval(() => {
    sweepShareConsents().catch((error) =>
      logger.consent.debug('SHL consent reconciliation error', { error: error instanceof Error ? error.message : String(error) }),
    )
  }, intervalMs)
  reconcilerTimer.unref?.()
}
