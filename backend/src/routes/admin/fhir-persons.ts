// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia, t, type Context } from 'elysia'
import {
  AdminFhirPerson,
  CommonErrorResponses,
  CreateFhirPersonRequest,
  ErrorResponse,
  FhirPersonLinksRequest,
  FhirPersonParams,
  FhirPersonSearchQuery,
} from '@/schemas'
import { handleAdminError } from '@/lib/admin-error-handler'
import { createPerson, FhirPersonError, readPerson, replacePersonLinks, searchPersons } from '@/lib/fhir-person-admin'

const PersonErrors = { ...CommonErrorResponses, 409: ErrorResponse, 502: ErrorResponse }
const ServerParam = t.Object({ serverName: FhirPersonParams.properties.serverName })

function personError(error: unknown, set: Context['set']) {
  if (!(error instanceof FhirPersonError)) return handleAdminError(error, set)
  set.status = error.status
  return { error: error.message }
}

const detail = (summary: string, description: string) => ({ summary, description, tags: ['healthcare-users'] })

/**
 * FHIR Person resources on a registered server, for linking console users. The proxy calls the server with
 * its own service account, since an admin console token is not issued for any FHIR server.
 */
export const fhirPersonsRoutes = new Elysia({ prefix: '/fhir-persons' })
  .get('/:serverName', async ({ params, query, set }) => {
    try {
      return await searchPersons(params.serverName, query)
    } catch (error) {
      return personError(error, set)
    }
  }, {
    params: ServerParam,
    query: FhirPersonSearchQuery,
    response: { 200: t.Array(AdminFhirPerson), ...PersonErrors },
    detail: detail('Search FHIR Persons', 'Search Person resources on a registered FHIR server, following its pages'),
  })
  .get('/:serverName/:personId', async ({ params, set }) => {
    try {
      return await readPerson(params.serverName, params.personId)
    } catch (error) {
      return personError(error, set)
    }
  }, {
    params: FhirPersonParams,
    response: { 200: AdminFhirPerson, ...PersonErrors },
    detail: detail('Get FHIR Person', 'Read one Person resource, with its links, from a registered FHIR server'),
  })
  .post('/:serverName', async ({ params, body, set }) => {
    try {
      const created = await createPerson(params.serverName, body)
      set.status = 201
      return created
    } catch (error) {
      return personError(error, set)
    }
  }, {
    params: ServerParam,
    body: CreateFhirPersonRequest,
    response: { 201: AdminFhirPerson, ...PersonErrors },
    detail: detail('Create FHIR Person', 'Create an active Person resource on a registered FHIR server'),
  })
  .put('/:serverName/:personId/links', async ({ params, body, set }) => {
    try {
      return await replacePersonLinks(params.serverName, params.personId, body)
    } catch (error) {
      return personError(error, set)
    }
  }, {
    params: FhirPersonParams,
    body: FhirPersonLinksRequest,
    response: { 200: AdminFhirPerson, ...PersonErrors },
    detail: detail('Replace FHIR Person Links', 'Replace the Patient, Practitioner and RelatedPerson links of a Person; refused with 409 when the Person changed since it was read'),
  })
