// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { z } from 'zod'

const optionalStrings = z.array(z.string()).optional()

export const OAuthErrorBody = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
})

export const AuthServerMetadataBody = z.looseObject({
  issuer: z.string().optional(),
  authorization_endpoint: z.string().optional(),
  token_endpoint: z.string().optional(),
  jwks_uri: z.string().optional(),
  registration_endpoint: z.string().optional(),
  device_authorization_endpoint: z.string().optional(),
  end_session_endpoint: z.string().optional(),
  revocation_endpoint: z.string().optional(),
  scopes_supported: optionalStrings,
  token_endpoint_auth_methods_supported: optionalStrings,
  code_challenge_methods_supported: optionalStrings,
  client_id_metadata_document_supported: z.boolean().optional(),
})
