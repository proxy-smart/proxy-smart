// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** Keycloak's web origin for "every origin of the client's redirect URIs". */
export const REDIRECT_URI_ORIGINS = '+'

/** scheme://host[:port] with a default port dropped and the host lowercased, or null for anything else. */
export function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

/** Keycloak matches a browser's Origin header against each web origin exactly, so only that form is accepted. */
export function webOriginRejection(origin: string): string | null {
  if (origin === REDIRECT_URI_ORIGINS) return null
  if (origin === '*') {
    return 'webOrigins: "*" allows every origin. List the origins the app is served from, '
      + 'or "+" for the origins of its redirect URIs.'
  }
  const canonical = origin.includes('*') ? null : httpOrigin(origin)
  if (canonical === origin) return null
  const hint = canonical ? `; use "${canonical}"` : ', for example "https://app.example.com"'
  return `webOrigins: "${origin}" is not an origin. An origin is http(s)://host[:port] with no path${hint}.`
}

export function webOriginsRejection(origins: readonly string[] | undefined): string | null {
  for (const origin of origins ?? []) {
    const rejection = webOriginRejection(origin)
    if (rejection) return rejection
  }
  return null
}

/** The distinct http(s) origins of a client's redirect URIs; custom-scheme redirects have none. */
export function redirectUriOrigins(uris: readonly string[]): string[] {
  return [...new Set(uris.map(httpOrigin).filter((origin): origin is string => origin !== null))]
}

export interface InvalidWebOrigin {
  clientId: string
  origin: string
  reason: string
}

/** Web origins already stored in Keycloak that the admin API would refuse today. */
export function invalidWebOrigins(clients: readonly { clientId?: string; webOrigins?: string[] }[]): InvalidWebOrigin[] {
  return clients.flatMap((client) => (client.webOrigins ?? []).flatMap((origin) => {
    const reason = webOriginRejection(origin)
    return reason ? [{ clientId: client.clientId ?? '(unnamed)', origin, reason }] : []
  }))
}
