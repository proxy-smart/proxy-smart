# Packages

Packages published from this repository. Each one exists because something in the platform was worth using without the platform.

<!-- generated:packages -->
| Package | What it is | Versioning | Reference |
|---|---|---|---|
| `@proxy-smart/api-client` | Typed fetch client for the Proxy Smart admin and FHIR API, generated from its OpenAPI spec. | platform | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/api-client/README.md) |
| `@proxy-smart/app-store` | SMART on FHIR app store — manifest discovery, visibility configuration, and registry CRUD. Framework-agnostic. | independent | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/app-store/README.md) |
| `@proxy-smart/cli` | Admin CLI for the proxy-smart SMART on FHIR authorization proxy. Authenticates via Keycloak OAuth (device flow or client_credentials) and drives the admin REST API. | platform | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/cli/README.md) |
| `@proxy-smart/extension-api` | The contract a Proxy Smart extension is loaded with: tenant types, the tenant resolver, and the API the backend hands an extension at startup. | independent | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/extension-api/README.md) |
| `@proxy-smart/guards` | Zero-dependency type guards for unknown JSON, the SMART configuration reader, plus the access posture contract (enforcement modes, posture keys and their settings) every Proxy Smart deployment declares. | independent | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/guards/README.md) |
| `@proxy-smart/healthlake` | AWS HealthLake behind Proxy Smart: the token-validation function of a SMART-enabled data store, and its identity provider configuration built from Proxy Smart's SMART configuration. | independent | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/healthlake/README.md) |
| `@proxy-smart/site-kit` | The server-rendered pieces every Proxy Smart web page shares: site chrome, app icons, product identity, URL safety and the base stylesheet. Hono JSX, themed through brandc. | independent | [README](https://github.com/proxy-smart/proxy-smart/blob/main/packages/site-kit/README.md) |
<!-- /generated:packages -->

The table is generated from each package's `package.json` by `bun run docs:generate`, so a new public package or a changed description shows up here without editing this page.

## Where the boundaries fall

`@proxy-smart/app-store` is small and exists for one reason: apps arrive in the catalog by two different routes, keyed two different ways, and the rule for hiding one is not the rule for hiding the other. Keeping that in a package keeps the two rules side by side.

`@proxy-smart/cli` is a binary first, but its entry point re-exports the pieces it is built from, so a deploy script can reuse the config resolution and token handling instead of shelling out.

`@proxy-smart/api-client` is generated from the OpenAPI spec this backend exports, which is why it lives here rather than anywhere else: a route change and its client change in the same commit.

`@proxy-smart/site-kit` exists so that a site built around a deployment renders the same chrome, icons and stylesheet as the backend's own pages without copying them. The backend serves its stylesheet at `/css/base.css`; a static site writes it out at build time.

`@proxy-smart/guards` has no dependencies and no runtime of its own. It holds the guards that narrow unknown JSON and the access posture contract (the enforcement modes, the keys of `access-posture.json` and the setting that overrides each), so the backend, the CLI, the admin UI and a site that reads a deployment's posture validate against one definition instead of a copy each.

## `packages/auth` is internal

The SMART authorization layer — launch context, session handling, scope narrowing, token enrichment — is a workspace package but is **not published**. It is `private: true`, so the publish pipeline skips it.

It is framework-agnostic and IdP-pluggable, and it stays that way because those are good properties for the code regardless of who installs it. But it is linked into the backend rather than talked to over a wire, so it is part of the same work as far as this repository's licence is concerned. Publishing it as a separately-licensed artifact would put a build dependency of an AGPL program outside that program's Corresponding Source, which is not a thing to do to anyone who takes this repository at its word.

That it is unpublished costs nothing in practice: nothing outside this repository consumed it.

## `elysia-mcp` moved out

Deriving MCP tools and resources from an Elysia route table has nothing to do with SMART or FHIR, so it now lives in its own repository, [Max-Health-Inc/elysia-mcp](https://github.com/Max-Health-Inc/elysia-mcp), and ships to public npm as [`@maxhealth.tech/elysia-mcp`](https://www.npmjs.com/package/@maxhealth.tech/elysia-mcp) under Apache-2.0, next to the `@maxhealth.tech/mcp-http` edge that serves what it derives. The backend installs it like any other dependency. Its source is public, so it stays inside the Corresponding Source a deployment of this repository has to offer, which is the property `packages/auth` is kept in-tree to protect.

The cost is that a change to the derivation no longer lands in the same commit as the route it serves: it is released there first, then picked up here by a version bump.

## Versioning

`@proxy-smart/api-client` and `@proxy-smart/cli` version in lockstep with the platform. See [Version Management](./tutorials/version-management.md) for how the version is set and which branch produces which release type.

A package that is meant to be usable *without* the platform should not inherit the platform's version, which is why `@proxy-smart/app-store`, `@proxy-smart/guards` and `@proxy-smart/site-kit` are marked `versionPolicy: independent` and are not stamped by releases they have no part in.
