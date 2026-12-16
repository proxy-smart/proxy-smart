// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { z } from 'zod'

export const ErrorBody = z.object({
  error: z.string(),
  message: z.string().optional(),
})
