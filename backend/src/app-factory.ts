// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { Elysia, t } from 'elysia'
import { openapiPlugin } from './lib/openapi-spec'
import { cors } from '@elysia/cors'
import { MCP_REQUEST_HEADERS, MCP_EXPOSED_RESPONSE_HEADERS } from '@maxhealth.tech/mcp-http'
import { isOriginAllowed, isPublicDiscoveryPath, refreshIfStale } from './lib/cors-origins'
import { BASE_CSS } from '@proxy-smart/site-kit'
import { keycloakPlugin } from './lib/keycloak-plugin'
import { fhirRoutes } from './routes/fhir'
import { appStateRoutes } from './routes/app-state'
import { statusRoutes } from './routes/status'
import { sourceRoutes } from './routes/source'
import { serverDiscoveryRoutes } from './routes/fhir-servers'
import { dicomServerDiscoveryRoutes } from './routes/dicom-servers'
import { monitoringStreamRoutes } from './routes/monitoring'
import { oauthWebSocket } from './routes/oauth-websocket'
import { consentWebSocket } from './routes/consent-websocket'
import { config } from './config'
import { adminRoutes } from './routes/admin'
import { authRoutes } from './routes/auth'
import { mcpMetadataRoutes } from './routes/auth/mcp-metadata'
import { mcpEndpointRoutes } from './routes/mcp-endpoint'
import { dicomwebRoutes } from './routes/dicomweb'
import { docsRoutes } from './routes/docs'
import { apiRoutes } from './routes/api'
import { brandBundleService } from './lib/brand-bundle'
import { getRuntimeBrandConfig } from './lib/runtime-config'
import { UserAccessBrandBundle } from './schemas'
import { discoverApps } from './lib/app-discovery'
import { DOCS_ROOT, serveDocs } from './lib/docs-files'
import { docsStageDecorator, stageRobotsHeader } from './web/deployment-stage'
import { adminUiAbsentPage, notFoundDocument } from './web/status-pages'
import { acceptsHtml, PAGE_SECURITY_HEADERS } from './web/render'
import { instanceResponse } from './web/instance-page'
import { appStoreResponse, type AppStoreQuery } from './web/app-store-page'
import { setDispatchApp } from './lib/ai/tool-registry'
import { adminUiRedirect, assetMounts as routedAssetMounts, hashedAssetRoutes, publicStaticPlugin, serveSpaIndex } from './web/static-assets'
import { PUBLIC_APPS_DIR, PUBLIC_ROOT } from './lib/paths'
import { tenantContextPlugin, tlsAskRoutes } from './lib/tenant-resolver'
import { tracingPlugin } from './lib/tracing/server-span'
import { platformRoutes } from './lib/extensions'
import { DependencyUnavailableError, unavailableResponse } from './lib/resilience/unavailable'

const APP_STORE_QUERY = t.Object({
    size: t.Optional(t.String()),
    page: t.Optional(t.String()),
})

function serveAppStore(query: AppStoreQuery): Response {
    const { appStoreUrl } = getRuntimeBrandConfig()
    if (appStoreUrl) return Response.redirect(appStoreUrl, 302)
    return appStoreResponse(discoverApps(), query)
}

/** The admin UI is a separate build; a deployment may ship without it and use the API or /mcp. */
async function serveAdminUi(request: Request): Promise<Response> {
    return adminUiRedirect(request.url, config.adminUiUrl) ?? (await serveSpaIndex('webapp', PUBLIC_ROOT, config.deploymentStage)) ?? adminUiAbsentPage()
}

function serveStageDocs(path: string): Promise<Response> {
    return serveDocs(path, DOCS_ROOT, docsStageDecorator(config.deploymentStage))
}

async function servePatientPicker(): Promise<Response> {
    return (await serveSpaIndex('patient-picker', PUBLIC_ROOT, config.deploymentStage)) ?? new Response('Not Found', { status: 404 })
}

/**
 * Elysia constructor options. Exported so the request-integrity test exercises the
 * real config — a test building its own Elysia would pass regardless.
 *
 * No `sanitize` here on purpose. It ran Bun.escapeHTML over every request-body
 * string (twice, since it escapes `&` too), corrupting inline JWKS, passwords and
 * URLs on ingest. Escaping belongs at HTML render, not at JSON ingest.
 */
export const ELYSIA_OPTIONS = {
    name: config.name,
    serve: {
        idleTimeout: 120
    },
    websocket: {
        idleTimeout: 120
    },
    aot: true,
} as const

export function createApp() {
    const assetMounts = routedAssetMounts()
    const app = new Elysia({ ...ELYSIA_OPTIONS })
        .onRequest(({ set }) => { Object.assign(set.headers, stageRobotsHeader(config.deploymentStage)) })
        .use(tenantContextPlugin)
        .use(tracingPlugin())
        .use(tlsAskRoutes)
        .use(platformRoutes)
        .use(cors({
            origin: (request: Request) => {
                // DICOMweb uses Bearer tokens, not cookies — safe to allow any origin.
                // Required for VS Code webviews, Electron apps, and embedded viewers.
                const path = new URL(request.url).pathname
                if (path.startsWith('/dicomweb')) return true

                const method = request.method === 'OPTIONS'
                    ? request.headers.get('access-control-request-method') ?? 'OPTIONS'
                    : request.method
                if (isPublicDiscoveryPath(path, method)) return true

                // Trigger background refresh if cache is stale
                refreshIfStale()

                // All other routes: check against dynamic origins (env + Keycloak webOrigins)
                const from = request.headers.get('origin') || ''
                return isOriginAllowed(from)
            },
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            // MCP headers come from mcp-http, the transport serving /mcp, so both CORS layers agree.
            allowedHeaders: ['X-Requested-With', 'Accept', 'Origin', 'If-Match', 'If-None-Match', ...MCP_REQUEST_HEADERS],
            // Explicit, or the plugin echoes request headers; dashboards read Content-Disposition for CSV names.
            exposeHeaders: [...MCP_EXPOSED_RESPONSE_HEADERS, 'Content-Disposition', 'ETag', 'Location'],
        }))
        .use(openapiPlugin())
        .use(publicStaticPlugin(assetMounts))
        .use(hashedAssetRoutes(assetMounts))
        .get('/css/base.css', () => new Response(BASE_CSS, {
            headers: { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
        }))
        .get('/webapp', ({ request }) => serveAdminUi(request))
        .get('/webapp/', ({ request }) => serveAdminUi(request))
        .get('/', () => instanceResponse(discoverApps()))
        // Browsers request /favicon.ico by default — redirect to our SVG icon
        .get('/favicon.ico', () => Response.redirect('/proxy-smart.svg', 301))
        // SMART apps directory
        .get('/apps.json', () => ({ apps: discoverApps() }))
        .get('/apps', ({ query }) => serveAppStore(query), { query: APP_STORE_QUERY })
        .get('/apps/', ({ query }) => serveAppStore(query), { query: APP_STORE_QUERY })
        // Patient Picker SPA fallback
        .get('/patient-picker', () => servePatientPicker())
        .get('/patient-picker/', () => servePatientPicker())
        .get('/patient-picker/*', () => servePatientPicker())
        // SMART app SPA fallback (serves apps from public/apps/ on VPS beta deployments)
        .get('/apps/:app', ({ params }) => {
            const index = Bun.file(`${PUBLIC_APPS_DIR}/${params.app}/index.html`)
            return index.exists().then(exists => exists ? index : new Response('Not Found', { status: 404 }))
        })
        .get('/apps/:app/', ({ params }) => {
            const index = Bun.file(`${PUBLIC_APPS_DIR}/${params.app}/index.html`)
            return index.exists().then(exists => exists ? index : new Response('Not Found', { status: 404 }))
        })
        .get('/apps/:app/*', ({ params, path }) => {
            // Serve static assets directly if they exist, otherwise SPA fallback
            const staticFile = Bun.file(`${PUBLIC_ROOT}${path}`)
            const index = Bun.file(`${PUBLIC_APPS_DIR}/${params.app}/index.html`)
            return staticFile.exists().then(exists =>
                exists ? staticFile : index.exists().then(idxExists =>
                    idxExists ? index : new Response('Not Found', { status: 404 })
                )
            )
        })
        // User-Access Brand Bundle (SMART 2.2.0 Section 8)
        .get('/branding.json', async ({ set, headers, status }) => {
            const result = await brandBundleService.respond(headers['if-none-match'])
            Object.assign(set.headers, result.headers)
            if (result.status === 304) return status(304, undefined)
            return result.bundle
        }, {
            response: { 200: UserAccessBrandBundle, 304: t.Void({ description: 'Not Modified: the If-None-Match tag is current' }) },
            detail: {
                summary: 'User-Access Brand Bundle',
                description: 'FHIR Bundle (collection) of Organization and Endpoint resources for User-Access Brands (SMART 2.2.0 Section 8)',
                tags: ['smart-apps']
            }
        })
        .get('/docs', () => serveStageDocs(''))
        .get('/docs/', () => serveStageDocs(''))
        .get('/docs/*', ({ params }) => serveStageDocs(params['*']))
        .use(keycloakPlugin)
        .use(docsRoutes)
        .use(mcpMetadataRoutes)
        .use(statusRoutes)
        .use(sourceRoutes)
        .use(serverDiscoveryRoutes)
        .use(dicomServerDiscoveryRoutes)
        .use(authRoutes)
        .use(adminRoutes)
        .use(apiRoutes)
        .use(monitoringStreamRoutes)
        .use(oauthWebSocket)
        .use(consentWebSocket)
        .use(mcpEndpointRoutes)
        .use(dicomwebRoutes)
        .use(appStateRoutes)
        .use(fhirRoutes)
        .onError(({ code, error, set, request }) => {
            if (error instanceof DependencyUnavailableError) return unavailableResponse(set, error)
            if (code === 'NOT_FOUND') {
                if ((request.headers.get('accept') ?? '').includes('application/json') && !acceptsHtml(request)) {
                    set.status = 404
                    return { error: 'Not Found', path: new URL(request.url).pathname }
                }
                // Return a styled HTML 404 page for browsers
                set.status = 404
                Object.assign(set.headers, PAGE_SECURITY_HEADERS)
                set.headers['content-type'] = 'text/html; charset=utf-8'
                return notFoundDocument(new URL(request.url).pathname)
            }
        })

    // MCP / AI-chat tools dispatch through app.handle() so guards and audit hooks run.
    setDispatchApp(app)

    return app
}
