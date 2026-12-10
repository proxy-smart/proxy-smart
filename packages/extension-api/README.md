# @proxy-smart/extension-api

The contract a Proxy Smart extension is loaded with.

The backend loads the modules listed in `PROXY_SMART_EXTENSIONS` at startup. Each module default-exports a `ProxySmartExtension`; the backend checks it with `isProxySmartExtension`, refuses one built for another `EXTENSION_API_VERSION`, and calls `register(api)` before it serves. A module that fails to load stops the start.

The `api` lets an extension register a tenant resolver, serve `/platform/*` on the deployment's own host, run work inside a tenant or for every tenant, reconcile a realm, verify a platform admin token and query the deployment's database.

The standard image ships no extensions.
