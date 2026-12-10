// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia, t } from 'elysia'
import { keycloakPlugin } from '@/lib/keycloak-plugin'
import {
  CommonErrorResponses,
  CreateIdentityProviderRequest,
  UpdateIdentityProviderRequest,
  IdentityProviderResponse,
  IdentityProviderConnectionTestResponse,
  CountResponse,
  SuccessResponse,
  type CountResponseType,
  type IdentityProviderResponseType,
  type IdentityProviderConnectionTestResponseType,
  type SuccessResponseType,
  type ErrorResponseType
} from '@/schemas'
import { handleAdminError } from '@/lib/admin-error-handler'
import { requireAdminClient } from '@/lib/admin-utils'
import { ensureIdpAttributeMappers } from '@/lib/idp-mappers'
import { ensureUpstreamAcrSessionNote } from '@/lib/upstream-acr'
import { testIdentityProviderConnection } from '@/lib/idp-connection-test'
import { missingConfigKeys } from '@/lib/idp-required-config'
import { idpConfigUrlRejection } from '@/lib/url-validation'
import { maskedSecretDestinationChanges } from '@/lib/idp-secret-destination'
import {
  linkedOrganizationIds,
  requestedOrganizationIds,
  syncOrganizationLinks,
  unknownOrganizationIds,
} from '@/lib/idp-organization-links'
import { logger } from '@/lib/logger'
import { maskSecretFields } from '@/lib/secret-mask'
import type KcAdminClient from '@keycloak/keycloak-admin-client'
import type IdentityProviderRepresentation from '@keycloak/keycloak-admin-client/lib/defs/identityProviderRepresentation.js'
import type { UserQuery } from '@keycloak/keycloak-admin-client/lib/resources/users.js'

const normalizeProvider = (
  provider: IdentityProviderRepresentation,
  userCount?: number
): IdentityProviderResponseType => {
  const organizationIds = linkedOrganizationIds(provider)
  return {
    alias: provider.alias,
    providerId: provider.providerId,
    displayName: provider.displayName,
    enabled: provider.enabled,
    config: maskSecretFields(provider.config ?? {}, ['clientSecret']),
    addReadTokenRoleOnCreate: provider.addReadTokenRoleOnCreate,
    firstBrokerLoginFlowAlias: provider.firstBrokerLoginFlowAlias,
    internalId: provider.internalId,
    linkOnly: provider.linkOnly,
    hideOnLogin: provider.hideOnLogin,
    postBrokerLoginFlowAlias: provider.postBrokerLoginFlowAlias,
    storeToken: provider.storeToken,
    trustEmail: provider.trustEmail,
    organizationIds,
    organizationId: organizationIds[0],
    userCount
  }
}

/** A 400 body naming organizations that do not exist, or null when all of them do. */
async function unknownOrganizationsError(admin: KcAdminClient, requested: readonly string[]): Promise<ErrorResponseType | null> {
  const unknown = await unknownOrganizationIds(admin, requested)
  return unknown.length > 0 ? { error: `Unknown organization id(s): ${unknown.join(', ')}` } : null
}

export const identityProvidersRoutes = new Elysia({ prefix: '/idps' })
  .use(keycloakPlugin)

  .get('/count', async ({ getAdmin, headers, set }): Promise<CountResponseType | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers }, 'read')
      const providers = await admin.identityProviders.find()
      // Count only enabled providers
      const enabledCount = providers.filter(provider => provider.enabled !== false).length
      return { count: enabledCount, total: providers.length }
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    response: {
      200: CountResponse,
      ...CommonErrorResponses
    },
    detail: {
      summary: 'Get Identity Providers Count',
      description: 'Get the count of enabled and total identity providers',
      tags: ['identity-providers']
    }
  })

  .get('/', async ({ getAdmin, headers, set }): Promise<IdentityProviderResponseType[] | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers }, 'read')
  const providers = await admin.identityProviders.find()

  // Fetch user counts per IdP in parallel
  const userCounts = await Promise.all(
    providers.map(async (provider) => {
      if (!provider.alias) return 0
      try {
        const linkedUsers: UserQuery = { idpAlias: provider.alias }
        return await admin.users.count(linkedUsers)
      } catch {
        return 0
      }
    })
  )

  return providers.map((provider, i) => normalizeProvider(provider, userCounts[i]))
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    response: {
      200: t.Array(IdentityProviderResponse),
      ...CommonErrorResponses
    },
    detail: {
      summary: 'List Identity Providers',
      description: 'Get all configured identity providers',
      tags: ['identity-providers']
    }
  })

  .post('/', async ({ getAdmin, body, headers, set }): Promise<IdentityProviderResponseType | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers })

      if (!body.alias || !body.providerId) {
        set.status = 400
        return { error: 'Alias and providerId are required' }
      }

      const missing = missingConfigKeys(body.providerId, body.config)
      if (missing.length > 0) {
        set.status = 400
        return {
          error: `Missing required config for providerId "${body.providerId}": ${missing.join(', ')}. ` +
            `Supply them under "config".`,
        }
      }

      const urlRejection = await idpConfigUrlRejection(body.config)
      if (urlRejection) {
        set.status = 400
        return { error: urlRejection }
      }

      const { organizationIds, organizationId, ...provider } = body
      const organizations = requestedOrganizationIds({ organizationIds, organizationId }) ?? []
      const unknownOrganizations = await unknownOrganizationsError(admin, organizations)
      if (unknownOrganizations) {
        set.status = 400
        return unknownOrganizations
      }

      await admin.identityProviders.create({
        ...provider,
        config: provider.config ?? {}
      })
      if (organizations.length > 0) {
        await syncOrganizationLinks(admin, body.alias, [], organizations)
      }

      // Brokered users carry no SMART attributes unless a mapper imports them. Best-effort.
      try {
        const mapperResult = await ensureIdpAttributeMappers(admin, body.alias)
        const stored = await admin.identityProviders.findOne({ alias: body.alias })
        const upstreamAcr = stored ? await ensureUpstreamAcrSessionNote(admin, stored) : false
        if (mapperResult.created.length > 0 || upstreamAcr) {
          logger.admin.info('Provisioned SMART attribute mappers on new identity provider', {
            alias: body.alias,
            created: mapperResult.created,
            upstreamAcr
          })
        }
      } catch (mapperError) {
        logger.admin.warn('Could not provision SMART attribute mappers on new identity provider', {
          alias: body.alias,
          error: mapperError instanceof Error ? mapperError.message : mapperError
        })
      }

      const created = await admin.identityProviders.findOne({ alias: body.alias })
      return normalizeProvider(created ?? {
        ...provider,
        organizationLinks: organizations.map((id) => ({ organizationId: id })),
      })
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    body: CreateIdentityProviderRequest,
    response: {
      200: IdentityProviderResponse,
      ...CommonErrorResponses
    },
    detail: {
      summary: 'Create Identity Provider',
      description: 'Create a new identity provider',
      tags: ['identity-providers']
    }
  })

  .get('/:alias', async ({ getAdmin, params, headers, set }): Promise<IdentityProviderResponseType | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers }, 'read')
      const provider = await admin.identityProviders.findOne({ alias: params.alias })
      if (!provider) {
        set.status = 404
        return { error: 'Identity provider not found' }
      }
      return normalizeProvider({ ...provider, alias: provider.alias ?? params.alias })
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    params: t.Object({
      alias: t.String({ description: 'Identity provider alias' })
    }),
    response: {
      200: IdentityProviderResponse,
      ...CommonErrorResponses
    },
    detail: {
      summary: 'Get Identity Provider',
      description: 'Get an identity provider by alias',
      tags: ['identity-providers']
    }
  })

  .post('/:alias/test-connection', async ({ getAdmin, params, headers, set }): Promise<IdentityProviderConnectionTestResponseType | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers })
      const provider = await admin.identityProviders.findOne({ alias: params.alias })
      if (!provider) {
        set.status = 404
        return { error: 'Identity provider not found' }
      }
      const result = await testIdentityProviderConnection({ ...provider, alias: provider.alias ?? params.alias })
      logger.admin.info('Identity provider connection tested', { alias: params.alias, status: result.status })
      return result
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    params: t.Object({
      alias: t.String({ description: 'Identity provider alias' })
    }),
    response: {
      200: IdentityProviderConnectionTestResponse,
      ...CommonErrorResponses
    },
    detail: {
      summary: 'Test Identity Provider Connection',
      description: 'Calls the URLs stored on the identity provider (OIDC discovery document or authorization and token endpoints, JWKS URL, SAML metadata or SSO URL) and reports whether each answers. Only the stored URLs are called, under the outbound URL policy, with a timeout and without following redirects.',
      tags: ['identity-providers']
    }
  })

  .put('/:alias', async ({ getAdmin, params, body, headers, set }): Promise<SuccessResponseType | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers })
      const existing = await admin.identityProviders.findOne({ alias: params.alias })
      if (!existing) {
        set.status = 404
        return { error: 'Identity provider not found' }
      }

      const { organizationIds, organizationId, ...changes } = body
      const config = changes.config ? { ...existing.config, ...changes.config } : existing.config
      const urlRejection = await idpConfigUrlRejection(config)
      if (urlRejection) {
        set.status = 400
        return { error: urlRejection }
      }
      const destinationChanges = maskedSecretDestinationChanges(existing.providerId, existing.config ?? {}, config ?? {})
      if (destinationChanges.length > 0) {
        set.status = 400
        return {
          error: 'config.clientSecret must be sent again',
          details: `This update changes ${destinationChanges.join(', ')}, which decide where the client secret is sent, ` +
            'so Keycloak will not reuse the stored secret. Include the actual secret in config.clientSecret.',
        }
      }

      const organizations = requestedOrganizationIds({ organizationIds, organizationId })
      if (organizations) {
        const unknownOrganizations = await unknownOrganizationsError(admin, organizations)
        if (unknownOrganizations) {
          set.status = 400
          return unknownOrganizations
        }
      }

      await admin.identityProviders.update(
        { alias: params.alias },
        { ...existing, ...changes, alias: params.alias, config }
      )
      if (organizations) {
        const links = await syncOrganizationLinks(admin, params.alias, linkedOrganizationIds(existing), organizations)
        if (links.linked.length > 0 || links.unlinked.length > 0) {
          logger.admin.info('Updated identity provider organization links', { alias: params.alias, ...links })
        }
      }
      return { success: true }
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    params: t.Object({
      alias: t.String({ description: 'Identity provider alias' })
    }),
    body: UpdateIdentityProviderRequest,
    response: {
      200: SuccessResponse,
      ...CommonErrorResponses
    },
    detail: {
      summary: 'Update Identity Provider',
      description: 'Update an identity provider by alias',
      tags: ['identity-providers']
    }
  })

  .delete('/:alias', async ({ getAdmin, params, headers, set }): Promise<SuccessResponseType | ErrorResponseType> => {
    try {
      const admin = await requireAdminClient({ getAdmin, headers })
      await admin.identityProviders.del({ alias: params.alias })
      return { success: true }
    } catch (error) {
      return handleAdminError(error, set)
    }
  }, {
    params: t.Object({
      alias: t.String({ description: 'Identity provider alias' })
    }),
    response: {
      200: SuccessResponse,
      ...CommonErrorResponses
    },
    detail: {
      summary: 'Delete Identity Provider',
      description: 'Delete an identity provider by alias',
      tags: ['identity-providers']
    }
  })
