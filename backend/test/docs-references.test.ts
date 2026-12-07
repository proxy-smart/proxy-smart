// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { ReferenceIndex } from '../scripts/docs/references'

const index = new ReferenceIndex([{ method: 'GET', path: '/admin/status' }], new Set(['get_admin_status']), new Set())
const removed = 'Drops the related PATCH/admin endpoints and `update_admin_fhir-servers_server_id_mcp`.\n'

describe('ReferenceIndex.stale', () => {
  it('flags a route or tool the repository no longer has', () => {
    expect(index.stale('docs/guide.md', removed).map(stale => stale.reference)).toEqual([
      'PATCH /admin',
      'update_admin_fhir-servers_server_id_mcp',
    ])
  })

  it('leaves changelogs alone, since they record what was removed', () => {
    expect(index.stale('CHANGELOG.md', removed)).toEqual([])
    expect(index.stale('packages/cli/CHANGELOG.md', removed)).toEqual([])
  })
})
