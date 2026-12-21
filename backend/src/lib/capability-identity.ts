// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { Reference } from 'fhir/r4'
import { PRODUCT } from '@proxy-smart/site-kit'
import { trimTrailingSlashes } from '@proxy-smart/guards'
import type { BrandConfigType } from '@/schemas'
import { brandIdentifier } from './brand-resources'
import { isRecord, parseJsonRecord } from './type-guards'

export interface DeploymentIdentity {
  software: { name: string }
  publisher: string
  custodian: Reference
}

export interface PublicImplementation {
  description: string
  url: string
}

/** The product, the organization publishing it, and that organization as the brand bundle identifies it. */
export function deploymentIdentity(brand: BrandConfigType): DeploymentIdentity {
  return {
    software: { name: PRODUCT.name },
    publisher: brand.name,
    custodian: { identifier: brandIdentifier(brand), display: brand.name },
  }
}

function upstreamDeclaredBase(statement: Record<string, unknown>): string | null {
  const url = isRecord(statement.implementation) ? statement.implementation.url : undefined
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? trimTrailingSlashes(url) : null
}

function rebased(statement: Record<string, unknown>, base: string): Record<string, unknown> {
  const declared = upstreamDeclaredBase(statement)
  if (!declared || declared === base) return statement
  return parseJsonRecord(JSON.stringify(statement).replaceAll(declared, base)) ?? statement
}

/** Present the deployment, not the upstream product or address, in a served CapabilityStatement; other bodies pass through. */
export function withPublicIdentity(body: string, deployment: DeploymentIdentity, implementation: PublicImplementation): string {
  const upstream = parseJsonRecord(body)
  if (upstream?.resourceType !== 'CapabilityStatement') return body

  const { name: _name, text: _text, ...rest } = rebased(upstream, implementation.url)
  return JSON.stringify({
    ...rest,
    publisher: deployment.publisher,
    software: deployment.software,
    implementation: { ...implementation, custodian: deployment.custodian },
  })
}
