// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export { createHealthLakeAuthorizer, resourceScopes } from './authorizer'
export type { HealthLakeAuthorizer, HealthLakeAuthorizerConfig, HealthLakeAuthPayload, HealthLakeEvent, HealthLakeResponse } from './authorizer'
export { healthLakeIdentityProvider } from './identity-provider'
export type { HealthLakeIdentityProviderConfiguration, IdentityProviderOptions } from './identity-provider'
