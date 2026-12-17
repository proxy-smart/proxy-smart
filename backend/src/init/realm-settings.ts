// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** Realm settings reconciled at startup, since --import-realm never updates an existing realm; every step is idempotent and non-fatal. */

import { config } from '../config'
import { logger } from '../lib/logger'
import { getAdminClient } from '../lib/kc-admin-factory'
import { emailSender, keycloakSmtpServer, mailService, RESEND_SMTP_HOST, type EmailSender, type MailService } from '../lib/email'
import { ENABLED_EVENT_TYPES } from '../lib/keycloak-event-types'
import { stringEntries } from '../lib/type-guards'
import { KEYCLOAK_REALM_MANAGEMENT_CLIENT, PRODUCT_ADMIN_PERMISSIONS, PRODUCT_ADMIN_ROLE } from '../lib/admin-roles'
import type KcAdminClient from '@keycloak/keycloak-admin-client'

type Realm = NonNullable<Awaited<ReturnType<KcAdminClient['realms']['findOne']>>>
type RealmPatch = Parameters<KcAdminClient['realms']['update']>[1]

interface RealmReconciliation {
  name: string
  isSatisfied: (realm: Realm) => boolean
  satisfiedMessage: string
  patch: (realm: Realm) => RealmPatch
  updatedMessage: string
  updatedMeta?: (realm: Realm) => Record<string, unknown>
}

/** Read the realm, compare, write only when it differs. */
async function reconcileRealm(step: RealmReconciliation): Promise<void> {
  const admin = await getAdminClient()
  if (!admin) {
    logger.keycloak.debug(`Skipping ${step.name} — no admin credentials configured`)
    return
  }

  try {
    const realm = await admin.realms.findOne({ realm: admin.realmName })
    if (!realm) {
      logger.keycloak.warn(`Could not read realm — skipping ${step.name}`)
      return
    }

    if (step.isSatisfied(realm)) {
      logger.keycloak.info(step.satisfiedMessage)
      return
    }

    await admin.realms.update({ realm: admin.realmName }, step.patch(realm))
    logger.keycloak.info(step.updatedMessage, step.updatedMeta?.(realm))
  } catch (error) {
    logger.keycloak.warn(`Could not reconcile ${step.name}`, {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

const RESEND_SMTP_HOSTS = new Set([RESEND_SMTP_HOST, 'smtp.resend.dev'])

/** Resend leaves an operator's own SMTP server alone; an SMTP_HOST is authoritative, down to port and user. */
function smtpSatisfied(realm: Realm, service: MailService, sender: EmailSender): boolean {
  const smtp = stringEntries(realm.smtpServer)
  if (!realm.resetPasswordAllowed || !smtp.host) return false
  if (service.kind === 'resend' && !RESEND_SMTP_HOSTS.has(smtp.host)) return true
  const desired = keycloakSmtpServer(service)
  const sameServer = service.kind === 'resend' || (smtp.port === String(desired.port) && (smtp.user ?? null) === desired.user)
  return sameServer && smtp.host === desired.host && smtp.from === sender.address && smtp.fromDisplayName === sender.name
}

/** The realm's SMTP server and password reset, from RESEND_API_KEY or SMTP_HOST; without either the realm is left alone. */
export async function ensureKeycloakSmtp(): Promise<void> {
  const service = mailService()
  if (!service) {
    logger.keycloak.debug('Skipping SMTP setup — neither RESEND_API_KEY nor SMTP_HOST is configured')
    return
  }
  const sender = emailSender()
  const server = keycloakSmtpServer(service)

  await reconcileRealm({
    name: 'SMTP setup',
    isSatisfied: realm => smtpSatisfied(realm, service, sender),
    satisfiedMessage: '✅ Keycloak SMTP and password reset already configured',
    patch: () => ({
      resetPasswordAllowed: true,
      smtpServer: {
        host: server.host,
        port: String(server.port),
        from: sender.address,
        fromDisplayName: sender.name,
        replyTo: sender.address,
        ssl: String(server.implicitTls),
        starttls: String(!server.implicitTls),
        auth: String(server.user !== null),
        ...(server.user !== null ? { user: server.user, password: server.password ?? '' } : {}),
      },
    }),
    updatedMessage: `✅ Keycloak SMTP configured (${service.kind === 'resend' ? 'Resend' : server.host}) and password reset enabled`,
  })
}

const EVENTS_EXPIRATION_SECONDS = 7 * 24 * 60 * 60

const missingEventTypes = (enabled: readonly string[] | undefined): string[] =>
  ENABLED_EVENT_TYPES.filter((type) => !enabled?.includes(type))

/** Ensure the realm records every event type the event loggers poll for, keeping any an operator added. */
export async function ensureKeycloakEventLogging(): Promise<void> {
  await reconcileRealm({
    name: 'event-logging setup',
    isSatisfied: realm => Boolean(
      realm.eventsEnabled && realm.adminEventsEnabled && realm.adminEventsDetailsEnabled,
    ) && missingEventTypes(realm.enabledEventTypes).length === 0,
    satisfiedMessage: '✅ Keycloak event logging already enabled',
    patch: realm => ({
      eventsEnabled: true,
      adminEventsEnabled: true,
      adminEventsDetailsEnabled: true,
      eventsExpiration: realm.eventsExpiration ?? EVENTS_EXPIRATION_SECONDS,
      eventsListeners: realm.eventsListeners?.length ? realm.eventsListeners : ['jboss-logging'],
      enabledEventTypes: [...(realm.enabledEventTypes ?? []), ...missingEventTypes(realm.enabledEventTypes)],
    }),
    updatedMessage: '✅ Keycloak event logging enabled via Admin API',
  })
}

/** Shipped in the Keycloak image (Dockerfile.keycloak) from keycloak/themes/proxy-smart. */
const LOGIN_THEME = 'proxy-smart'

/** A realm imported before the export set `loginTheme` still renders stock keycloak.v2. */
export async function ensureLoginTheme(): Promise<void> {
  await reconcileRealm({
    name: 'login theme',
    isSatisfied: realm => realm.loginTheme === LOGIN_THEME,
    satisfiedMessage: '✅ Login theme already set',
    patch: () => ({ loginTheme: LOGIN_THEME }),
    updatedMessage: '✅ Login theme set on realm',
    updatedMeta: realm => ({ loginTheme: LOGIN_THEME, previous: realm.loginTheme ?? '(default)' }),
  })
}

/** The Organizations Admin API 404s until the realm enables the feature. */
export async function ensureOrganizationsEnabled(): Promise<void> {
  await reconcileRealm({
    name: 'organizations',
    isSatisfied: realm => Boolean(realm.organizationsEnabled),
    satisfiedMessage: '✅ Keycloak Organizations already enabled',
    patch: () => ({ organizationsEnabled: true }),
    updatedMessage: '✅ Keycloak Organizations enabled on realm',
  })
}

/** Realm roles every user must hold through the default role; without offline_access the code exchange fails with "Offline tokens not allowed". */
const DEFAULT_ROLE_CHILDREN = ['offline_access', 'user']

/** A realm imported from an export keeps an empty default role, and --import-realm never repairs an existing realm, so the composites are reconciled here. */
export async function ensureDefaultRoleComposites(): Promise<void> {
  const admin = await getAdminClient()
  if (!admin) {
    logger.keycloak.debug('Skipping default-role composites — no admin credentials configured')
    return
  }
  try {
    const realm = await admin.realms.findOne({ realm: admin.realmName })
    const defaultRoleId = realm?.defaultRole?.id
    if (!defaultRoleId) {
      logger.keycloak.warn('Realm names no default role — skipping default-role composites')
      return
    }
    const granted = new Set((await admin.roles.getCompositeRolesForRealm({ id: defaultRoleId })).map((role) => role.name))
    const missing = DEFAULT_ROLE_CHILDREN.filter((name) => !granted.has(name))
    if (missing.length === 0) {
      logger.keycloak.info('✅ Default role already grants offline_access and user')
      return
    }
    const roles = (await Promise.all(missing.map((name) => admin.roles.findOneByName({ name })))).flatMap((role) => role ?? [])
    if (roles.length < missing.length) logger.keycloak.warn('Some default-role children do not exist in the realm', { missing })
    if (roles.length > 0) {
      await admin.roles.createComposite({ roleId: defaultRoleId }, roles)
      logger.keycloak.info('✅ Default role now grants', { roles: roles.map((role) => role.name) })
    }
  } catch (error) {
    logger.keycloak.warn('Could not reconcile default-role composites', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Gives a realm older than the product admin role that role with its permissions. Assigning it stays an admin's decision, and a role that grants anything is left alone. */
export async function ensureProductAdminRole(): Promise<void> {
  const admin = await getAdminClient()
  if (!admin) {
    logger.keycloak.debug('Skipping product admin role — no admin credentials configured')
    return
  }
  try {
    const existing = await admin.roles.findOneByName({ name: PRODUCT_ADMIN_ROLE })
    if (existing?.composite) return
    const [managementClient] = await admin.clients.find({ clientId: KEYCLOAK_REALM_MANAGEMENT_CLIENT })
    if (!managementClient?.id) {
      logger.keycloak.warn('Realm has no realm-management client — skipping product admin role')
      return
    }
    const permissions = (await admin.clients.listRoles({ id: managementClient.id }))
      .filter((role) => role.name && PRODUCT_ADMIN_PERMISSIONS.includes(role.name))

    if (!existing) await admin.roles.create({ name: PRODUCT_ADMIN_ROLE, description: 'Administer this Proxy Smart deployment (admin API + admin UI)' })
    const role = existing ?? await admin.roles.findOneByName({ name: PRODUCT_ADMIN_ROLE })
    if (!role?.id) throw new Error('the role could not be read back')

    const refused: string[] = []
    for (const permission of permissions) {
      await admin.roles.createComposite({ roleId: role.id }, [permission]).catch(() => { refused.push(permission.name ?? '') })
    }
    logger.keycloak.info('✅ Set up the product admin role; assign it to the people who administer this deployment', { role: PRODUCT_ADMIN_ROLE })
    if (refused.length > 0) {
      logger.keycloak.warn('The service account may not grant these permissions, so the product admin role lacks them', { refused })
    }
  } catch (error) {
    logger.keycloak.warn('Could not set up the product admin role', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Keycloak's declarative user profile silently drops undeclared attributes, including IdP-imported ones. */
const SMART_USER_ATTRIBUTES = [
  { name: 'fhirUser', displayName: 'FHIR User Reference', permissions: { view: ['admin', 'user'], edit: ['admin'] }, multivalued: false },
  { name: 'patient_context', displayName: 'Patient Context (Admin)', permissions: { view: ['admin', 'user'], edit: ['admin'] }, multivalued: false },
  { name: 'encounter_context', displayName: 'Encounter Context (Admin)', permissions: { view: ['admin', 'user'], edit: ['admin'] }, multivalued: false },
  { name: 'fhir_persons', displayName: 'FHIR Person Associations', permissions: { view: ['admin'], edit: ['admin'] }, multivalued: false },
  { name: 'organization', displayName: 'Organization', permissions: { view: ['admin', 'user'], edit: ['admin'] }, multivalued: false },
  { name: 'lastLogin', displayName: 'Last Login', permissions: { view: ['admin'], edit: ['admin'] }, multivalued: false },
]

/** The attributes the proxy needs, plus the ones this deployment imports from its identity providers. */
export function requiredUserAttributes(extraNames: readonly string[]) {
  const known = new Set(SMART_USER_ATTRIBUTES.map(attribute => attribute.name))
  const extra = [...new Set(extraNames)].filter(name => !known.has(name)).map(name => (
    { name, displayName: name, permissions: { view: ['admin', 'user'], edit: ['admin'] }, multivalued: false }
  ))
  return [...SMART_USER_ATTRIBUTES, ...extra]
}

/** Not reconcileRealm: the user profile has its own admin endpoint. */
export async function ensureUserProfileAttributes(): Promise<void> {
  const admin = await getAdminClient()
  if (!admin) {
    logger.keycloak.debug('Skipping user-profile check — no admin credentials configured')
    return
  }

  try {
    const profile = await admin.users.getProfile()
    const attributes = profile.attributes ?? []
    const declared = new Set(attributes.map(attribute => attribute.name))
    const missing = requiredUserAttributes(config.keycloak.userProfileAttributes).filter(attribute => !declared.has(attribute.name))

    if (missing.length === 0) {
      logger.keycloak.info('✅ User Profile already has all required attributes')
      return
    }

    await admin.users.updateProfile({ ...profile, attributes: [...attributes, ...missing] })

    logger.keycloak.info(`✅ User Profile updated — added ${missing.map(a => a.name).join(', ')}`)
  } catch (error) {
    logger.keycloak.warn('Could not auto-update User Profile attributes', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
