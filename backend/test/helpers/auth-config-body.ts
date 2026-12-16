// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { z } from 'zod'

export const AuthConfigBody = z.object({
  keycloak: z.record(z.string(), z.unknown()),
})
