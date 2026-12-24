# @proxy-smart/extension-api

The contract a Proxy Smart extension is loaded with.

The backend loads the modules listed in `PROXY_SMART_EXTENSIONS` at startup. Each module default-exports a `ProxySmartExtension`; the backend checks it with `isProxySmartExtension`, refuses one built for another `EXTENSION_API_VERSION`, and calls `register(api)` before it serves. A module that fails to load stops the start.

The `api` lets an extension register a tenant resolver, serve `/platform/*` on the deployment's own host, run work inside a tenant or for every tenant, reconcile a realm, verify a platform admin token and query the deployment's database.

The standard image ships no extensions.

## Upstream authentication

`registerUpstreamAuth({ name, authenticate })` lets an extension authenticate the requests the backend sends to an upstream FHIR server, for servers whose `upstreamAuth` setting names it (`PATCH /admin/fhir-servers/{server_id}/settings`). For such a server the backend never forwards the caller's `Authorization` header, and hands over only the FHIR, content negotiation and tracing headers of a request. Every request to it, proxied FHIR requests as well as the backend's own lookups and capability fetches, goes through `authenticate`, which receives the URL, method, headers and exact body bytes and returns the headers to send. `caller` names the user (`subject`, `clientId`, `tenant`) and the `scopes` their token was granted when the request carries the caller's own token, so an extension can narrow its own credentials to them; it is absent for the backend's own lookups. The token itself is never passed. A server that names an upstream authentication no loaded extension registered gets no request at all.

The method is optional on `ProxySmartExtensionApi`, so an extension checks for it before calling it on an older backend.
