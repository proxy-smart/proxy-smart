// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { discoverApps, servedAppOfCategory, type DiscoveredApp } from '../src/lib/app-discovery'
import { config } from '../src/config'
import { getRuntimeConsentConfig } from '../src/lib/runtime-config'
import { appStoreAdminRoutes } from '../src/routes/admin/app-store'
import { getHiddenAppIds, getPublishedApps, hideApp, publishApp, showApp, unpublishApp } from '../src/lib/app-store-config'
import { z } from 'zod'
import { jsonBody } from './helpers/http'

const AdminAppListSchema = z.object({ apps: z.array(z.object({ id: z.string(), hidden: z.boolean() })) })

const originalCwd = process.cwd()
let root = ''

const filesystemIds = (apps: DiscoveredApp[]): string[] => apps.filter(app => app.source === 'filesystem').map(app => app.id).sort()

function writeManifest(dir: string, manifest: Record<string, string>): void {
  mkdirSync(join(root, 'public', 'apps', dir), { recursive: true })
  writeFileSync(join(root, 'public', 'apps', dir, 'smart-manifest.json'), JSON.stringify(manifest))
}

async function clearAppStore(): Promise<void> {
  for (const id of [...getHiddenAppIds()]) await showApp(id)
  for (const app of [...getPublishedApps()]) await unpublishApp(app.clientId)
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'app-discovery-'))
  writeManifest('patient-portal', { client_id: 'patient-portal', client_name: 'Patient Portal', category: 'clinical' })
  writeManifest('consent', { client_id: 'consent-app', client_name: 'Consent Manager', category: 'consent', logoUri: 'icon.svg' })
  mkdirSync(join(root, 'public', 'apps', 'no-manifest'), { recursive: true })
  process.chdir(root)
  await clearAppStore()
})

afterEach(clearAppStore)

afterAll(() => {
  process.chdir(originalCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('discoverApps', () => {
  it.serial('reads public/apps under the working directory, where the image and the compose volume put it', () => {
    expect(filesystemIds(discoverApps())).toEqual(['consent', 'patient-portal'])
  })

  it.serial('flags hidden apps and lists them only when asked', async () => {
    await hideApp('consent')
    expect(filesystemIds(discoverApps())).toEqual(['patient-portal'])
    const consent = discoverApps({ includeHidden: true }).find(app => app.id === 'consent')
    expect(consent?.hidden).toBe(true)
  })

  it.serial('lets an app the realm published win a client id over the copy the image serves', async () => {
    await publishApp({ clientId: 'consent-app', name: 'Consent', description: '', launchUrl: 'https://consent.example', category: 'consent' })

    const consent = discoverApps().filter(app => app.client_id === 'consent-app')
    expect(consent.map(app => [app.source, app.launch_url])).toEqual([['registered', 'https://consent.example']])
    expect(filesystemIds(discoverApps())).toEqual(['patient-portal'])
  })

  it.serial('keeps a published app hidden when the realm hides it, without falling back to the served copy', async () => {
    await publishApp({ clientId: 'patient-portal', name: 'Portal', description: '', launchUrl: 'https://portal.example', category: 'clinical' })
    await hideApp('patient-portal')

    expect(discoverApps().map(app => app.client_id)).not.toContain('patient-portal')
    const all = discoverApps({ includeHidden: true }).filter(app => app.client_id === 'patient-portal')
    expect(all.map(app => app.source)).toEqual(['registered'])
  })

  it.serial('turns a logo file the manifest names into the URL its app directory serves it at', () => {
    const consent = discoverApps().find(app => app.id === 'consent')
    expect(consent?.logoUri).toBe(`${config.baseUrl}/apps/consent/icon.svg`)
  })

  it.serial('makes the consent app it serves the default consent app, even while hidden from the store', async () => {
    await hideApp('consent')
    expect(servedAppOfCategory('consent')?.client_id).toBe('consent-app')
    expect(getRuntimeConsentConfig().appClientId).toBe('consent-app')
  })

  it.serial('serves the admin list from the same discovery, hidden apps included and flagged', async () => {
    await hideApp('consent')
    const response = await appStoreAdminRoutes.handle(new Request('http://localhost/app-store/'))
    expect(response.status).toBe(200)
    const body = await jsonBody(response, AdminAppListSchema)
    expect(body.apps.find(app => app.id === 'consent')?.hidden).toBe(true)
    expect(body.apps.find(app => app.id === 'patient-portal')?.hidden).toBe(false)
  })
})
