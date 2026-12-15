// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { join } from 'path'
import { readdirSync, readFileSync, existsSync } from 'fs'
import { getHiddenAppIds, getPublishedApps, type PublishedApp } from './app-store-config'
import { resolveAppIcon } from './app-store-icons'
import { PUBLIC_APPS_DIR } from './paths'
import { config } from '@/config'
import { isHttpUrl } from './type-guards'

export interface DiscoveredApp {
    id: string
    launch_url: string
    client_id: string
    client_name: string
    description: string
    scope: string
    category: string
    icon: string
    logoUri?: string
    grant_types: string[]
    token_endpoint_auth_method: string
    hidden: boolean
    source: 'filesystem' | 'registered'
}

const IMAGE_FILE = /\.(svg|png|jpe?g|webp|gif|ico)$/i

/** A manifest may name its logo by a file in the app's own directory; that becomes the URL the app serves it at. */
function manifestLogo(dirName: string, logo: unknown): unknown {
    if (typeof logo !== 'string' || isHttpUrl(logo) || !IMAGE_FILE.test(logo)) return logo
    return new URL(logo, `${config.baseUrl}/apps/${dirName}/`).href
}

function readManifestApp(dirName: string, hiddenIds: ReadonlySet<string>): DiscoveredApp | null {
    const manifestPath = join(PUBLIC_APPS_DIR, dirName, 'smart-manifest.json')
    if (!existsSync(manifestPath)) return null
    try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
        const { icon, logoUri } = resolveAppIcon(manifestLogo(dirName, manifest.logoUri) ?? manifest.icon, manifest.category)
        return {
            id: dirName,
            launch_url: `/apps/${dirName}/`,
            client_id: manifest.client_id ?? dirName,
            client_name: manifest.client_name ?? dirName,
            description: manifest.description ?? '',
            scope: manifest.scope ?? '',
            category: manifest.category ?? 'other',
            icon,
            logoUri,
            grant_types: manifest.grant_types ?? ['authorization_code'],
            token_endpoint_auth_method: manifest.token_endpoint_auth_method ?? 'none',
            hidden: hiddenIds.has(dirName),
            source: 'filesystem',
        }
    } catch {
        return null
    }
}

function filesystemApps(hiddenIds: ReadonlySet<string>): DiscoveredApp[] {
    if (!existsSync(PUBLIC_APPS_DIR)) return []
    return readdirSync(PUBLIC_APPS_DIR, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .flatMap(entry => readManifestApp(entry.name, hiddenIds) ?? [])
}

function publishedApp(app: PublishedApp, hiddenIds: ReadonlySet<string>): DiscoveredApp {
    const { icon, logoUri } = resolveAppIcon(app.logoUri, app.category)
    return {
        id: app.clientId,
        launch_url: app.launchUrl,
        client_id: app.clientId,
        client_name: app.name,
        description: app.description,
        scope: '',
        category: app.category,
        icon,
        logoUri,
        grant_types: ['authorization_code'],
        token_endpoint_auth_method: 'none',
        hidden: hiddenIds.has(app.clientId),
        source: 'registered',
    }
}

/** The app this deployment serves under public/apps for a category, e.g. its consent app. */
export function servedAppOfCategory(category: string): DiscoveredApp | undefined {
    return filesystemApps(new Set(getHiddenAppIds())).find(app => app.category === category)
}

/** Published registered apps plus filesystem apps under public/apps; the realm's published app wins a shared client id. */
export function discoverApps({ includeHidden = false } = {}): DiscoveredApp[] {
    const hiddenIds = new Set(getHiddenAppIds())
    const published = getPublishedApps().map(app => publishedApp(app, hiddenIds))
    const publishedClientIds = new Set(published.map(app => app.client_id))
    const apps = [
        ...filesystemApps(hiddenIds).filter(app => !publishedClientIds.has(app.client_id)),
        ...published,
    ]
    return includeHidden ? apps : apps.filter(app => !app.hidden)
}
