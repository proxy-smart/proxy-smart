// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { invalidWebOrigins } from '../src/lib/web-origins'
import { DEV_REALM_EXPORT_PATH, readRealmExport } from './helpers/realm-exports'

describe('web origins in the development realm', () => {
  const clients = readRealmExport(DEV_REALM_EXPORT_PATH).clients ?? []

  it('gives no client a web origin the admin API would refuse', () => {
    expect(invalidWebOrigins(clients).map(({ clientId, origin }) => `${clientId} ${origin}`)).toEqual([])
  })

  it('names only loopback origins, except hosted tools a client really runs on', () => {
    const hosted = new Set(['https://vscode.dev', 'https://insiders.vscode.dev'])
    const remote = clients.flatMap((client) => (client.webOrigins ?? [])
      .filter((origin) => origin !== '+' && !hosted.has(origin) && URL.canParse(origin) && new URL(origin).hostname !== 'localhost')
      .map((origin) => `${client.clientId} ${origin}`))
    expect(remote).toEqual([])
  })
})
