// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type KeycloakAdminClient from '@keycloak/keycloak-admin-client'
import type UserRepresentation from '@keycloak/keycloak-admin-client/lib/defs/userRepresentation.js'
import { parseFhirPersons } from './fhir-person-associations'
import { getAttr } from './keycloak-component-config'
import type { AdminAccess } from './admin-roles'

type KeycloakUser = UserRepresentation

/** The credential of a Bearer Authorization header; the scheme name is case-insensitive (RFC 7235 §2.1). */
export function extractBearerToken(headers: Record<string, string | undefined>): string | null {
  const header = headers.authorization ?? headers.Authorization
  const match = header ? /^Bearer +(.+)$/i.exec(header.trim()) : null
  return match ? match[1].trim() : null
}

export const UNAUTHORIZED_RESPONSE = {
  error: 'Authorization header required'
}

export class AuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthenticationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Authentic, correctly audienced token whose roles lack admin access (vs AuthenticationError). */
export class AuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthorizationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Keycloak refused a token exchange the backend asked for; carries Keycloak's OAuth error, never the token. */
export class TokenExchangeRefusedError extends ConfigurationError {
  constructor(message: string, readonly keycloakError: string | undefined, readonly keycloakDescription: string | undefined) {
    super(message);
    this.name = 'TokenExchangeRefusedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface AdminRequestContext {
  getAdmin: (token: string, access?: AdminAccess) => Promise<KeycloakAdminClient>
  headers: Record<string, string | undefined>
}

/** Bearer token or AuthenticationError, which handleAdminError answers with 401. */
export function requireBearerToken(headers: Record<string, string | undefined>): string {
  const token = extractBearerToken(headers)
  if (!token) throw new AuthenticationError(UNAUTHORIZED_RESPONSE.error)
  return token
}

export async function requireAdminClient(
  { getAdmin, headers }: AdminRequestContext,
  access?: AdminAccess
): Promise<KeycloakAdminClient> {
  return getAdmin(requireBearerToken(headers), access)
}

export function mapHealthcareUser(user: KeycloakUser) {
  const fhirPersons = parseFhirPersons(getAttr(user.attributes, 'fhir_persons'))
  const lastLogin = getAttr(user.attributes, 'lastLogin')

  return {
    id: user.id ?? '',
    username: user.username ?? '',
    email: user.email ?? '',
    firstName: user.firstName ?? '',
    lastName: user.lastName ?? '',
    enabled: user.enabled ?? false,
    attributes: user.attributes ?? {},
    createdTimestamp: user.createdTimestamp ?? 0,
    lastLogin: lastLogin ? Number(lastLogin) : null,
    organization: getAttr(user.attributes, 'organization'),
    fhirPersons,
    emailVerified: user.emailVerified,
    fhirUser: getAttr(user.attributes, 'fhirUser')
  }
}

export function emailChanged(change: { email?: string }, stored: Pick<KeycloakUser, 'email'>): boolean {
  return change.email !== undefined && change.email.toLowerCase() !== stored.email?.toLowerCase()
}

/** A changed address is unverified until proven again, unless the caller says otherwise. */
export function emailVerifiedAfter(
  change: { email?: string; emailVerified?: boolean },
  stored: Pick<KeycloakUser, 'email' | 'emailVerified'>,
): boolean | undefined {
  return change.emailVerified ?? (emailChanged(change, stored) ? false : stored.emailVerified)
}

/** Null removes the attribute; legacyAttributeName is written alongside for backwards compatibility. */
export async function setUserAttribute(
  admin: KeycloakAdminClient,
  userId: string,
  attributeName: string,
  value: string | boolean | null,
  legacyAttributeName?: string
): Promise<void> {
  const user = await admin.users.findOne({ id: userId })
  if (!user) {
    throw new Error('User not found')
  }

  const attributes = user.attributes || {}
  
  if (value === null || value === undefined) {
    delete attributes[attributeName]
    if (legacyAttributeName) {
      delete attributes[legacyAttributeName]
    }
  } else {
    attributes[attributeName] = [String(value)]
    if (legacyAttributeName) {
      attributes[legacyAttributeName] = [String(value)]
    }
  }

  await admin.users.update({ id: userId }, {
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    enabled: user.enabled,
    emailVerified: user.emailVerified,
    attributes
  })
}

export function getUserAttribute(user: KeycloakUser, attributeName: string): string {
  return getAttr(user.attributes, attributeName) ?? ''
}

export function getUserAttributeBoolean(user: KeycloakUser, attributeName: string): boolean {
  return getAttr(user.attributes, attributeName) === 'true'
}
