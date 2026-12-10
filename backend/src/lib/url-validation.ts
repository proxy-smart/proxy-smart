// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { checkExternalUrl, type ExternalUrlPolicy } from '@proxy-smart/auth'
import { currentTenant } from '@/lib/tenant-context'

export const outboundUrlPolicy: ExternalUrlPolicy = { allowInternal: process.env.NODE_ENV === 'development' }

const LDAP_PROTOCOLS = ['ldap:', 'ldaps:']

/** Inside a tenant, an upstream URL its admin registers must resolve to public addresses only; the deployment realm keeps its own rules. */
export async function tenantUrlRejection(url: string, protocols?: readonly string[]): Promise<string | undefined> {
  if (!currentTenant()) return undefined
  const check = await checkExternalUrl(url, { protocols })
  return check.valid ? undefined : `URL rejected: ${check.reason}`
}

/** A base URL that parses, and inside a tenant points at a public host. */
export async function baseUrlRejection(url: string): Promise<string | undefined> {
  if (!URL.canParse(url)) return 'Invalid base URL'
  return tenantUrlRejection(url)
}

/** Keycloak calls an identity provider's URLs itself, so each `*Url` setting is checked. */
export async function idpConfigUrlRejection(config: Record<string, unknown> | undefined): Promise<string | undefined> {
  for (const [key, value] of Object.entries(config ?? {})) {
    if (!/url$/i.test(key) || typeof value !== 'string' || value.trim() === '') continue
    const rejection = await tenantUrlRejection(value.trim())
    if (rejection) return `${key}: ${rejection}`
  }
  return undefined
}

/** A federation connection URL may list several space-separated LDAP servers; Keycloak connects to each. */
export async function ldapUrlRejection(connectionUrl: string | undefined): Promise<string | undefined> {
  for (const url of (connectionUrl ?? '').split(/\s+/).filter(Boolean)) {
    const rejection = await tenantUrlRejection(url, LDAP_PROTOCOLS)
    if (rejection) return `${url}: ${rejection}`
  }
  return undefined
}
