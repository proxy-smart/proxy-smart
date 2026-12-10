// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { t } from 'elysia'
import { monitoringEndpoint, type MonitoringEndpoint } from './factory'

export interface JsonlExportConfig {
  path?: string
  journal: { exportJsonl(): Promise<string> }
  /** Filename stem; the date and .jsonl are appended */
  downloadPrefix: string
  summary: string
  description: string
  onError: (error: unknown) => void
}

/** JSONL download endpoint for a journal: the shared store when one is configured, else this node's log file. */
export function createJsonlExportSpec(cfg: JsonlExportConfig): MonitoringEndpoint {
  return monitoringEndpoint({
    path: cfg.path ?? '/events/export',
    handler: async ({ set }) => {
      const filename = `${cfg.downloadPrefix}-${new Date().toISOString().split('T')[0]}.jsonl`
      set.headers['Content-Type'] = 'application/x-jsonlines'
      set.headers['Content-Disposition'] = `attachment; filename="${filename}"`
      try {
        return await cfg.journal.exportJsonl()
      } catch (error) {
        cfg.onError(error)
        set.status = 500
        throw new Error(`Failed to export ${cfg.downloadPrefix}`, { cause: error })
      }
    },
    response: t.String(),
    summary: cfg.summary,
    description: cfg.description,
  })
}
