// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { EXTENSION_API_VERSION, type ProxySmartExtension, type ProxySmartExtensionApi, type Tenant } from '@proxy-smart/extension-api'
import { TENANT } from './fixtures'

/** Serves the tenant realm to requests addressed to the tenant host; every other host stays on the deployment's realm. */
function tenant(): Tenant {
  const origin = new URL(process.env.BASE_URL ?? 'http://localhost:8445')
  origin.hostname = TENANT.host
  const secret = process.env.KEYCLOAK_ADMIN_CLIENT_SECRET
  return {
    realm: TENANT.realm,
    origin: origin.origin,
    ...(secret && { adminClient: { id: process.env.KEYCLOAK_ADMIN_CLIENT_ID ?? 'admin-service', secret } }),
  }
}

const served = tenant()
let host: ProxySmartExtensionApi | null = null

const extension: ProxySmartExtension = {
  name: 'adversarial-tenant',
  apiVersion: EXTENSION_API_VERSION,
  register(api) {
    host = api
    api.registerTenantResolver({
      resolve: (request) => (new URL(request.url).hostname === TENANT.host ? { tenant: served } : 'default'),
      list: async () => [served],
    })
  },
  async started() {
    const api = host
    if (!api) return
    if (!(await api.runInTenant(served, () => api.reconcileRealm()))) api.logger.warn('The adversarial tenant realm did not reconcile')
  },
}

export default extension
