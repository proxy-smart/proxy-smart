# Administration

Everything a deployment knows beyond its environment variables is configured at runtime through the admin API under `/admin`: SMART apps, FHIR and DICOM servers, users, scopes, identity providers, organizations, branding, consent enforcement and the MCP endpoint. A new FHIR server or SMART client needs no redeploy. The same routes are reachable as MCP tools and resources at `/mcp` and through the `proxy-smart` CLI.

The Proxy Smart admin UI is one client of this API. It is a separate product from [proxy-smart/proxy-smart-admin-ui](https://github.com/proxy-smart/proxy-smart-admin-ui) and ships its own user guide, in the [`docs/` folder of that repository](https://github.com/proxy-smart/proxy-smart-admin-ui/tree/develop/docs), which describes each screen and links back here for rules and routes. How a deployment serves the UI is in [Apps in the image](../deployment.md#apps-in-the-image). These pages describe what each area does, its rules and defaults, and its routes.

## Who may call it

Every admin route needs a bearer token issued by the deployment's realm to the admin UI client (`KEYCLOAK_ADMIN_UI_CLIENT_ID`, default `admin-ui`) or to the admin service account (`KEYCLOAK_ADMIN_CLIENT_ID`).

- **Administrators** hold the `proxy-smart-admin` realm or client role, or one of Keycloak's `realm-management` write roles. `KEYCLOAK_ADMIN_REALM_ROLES` and `KEYCLOAK_ADMIN_CLIENT_ROLES` name other roles instead. See [The `proxy-smart-admin` role](../keycloak-features.md#the-proxy-smart-admin-role).
- **Auditors** hold `proxy-smart-auditor` (or the roles in `KEYCLOAK_AUDITOR_ROLES`) and may call the `GET` routes under `/admin/fhir-servers`, `/admin/idps` and `/admin/monitoring`.

A missing or invalid token answers 401; a token issued to another client, or without one of these roles, answers 403. Every change made through the API is recorded in the [admin audit log](./monitoring.md#admin-audit-monitoring).

## Areas

| Area | Page | Routes |
|---|---|---|
| SMART apps, App Store, Dynamic Client Registration | [SMART Apps](./smart-apps.md) | `/admin/smart-apps`, `/admin/app-store`, `/admin/client-registration` |
| Scopes, scope sets, protocol mappers | [Scope Management](./scope-management.md) | `/admin/smart-scopes`, `/admin/scope-sets`, `/admin/scope-mappers` |
| Launch context | [Launch Context](./launch-context.md) | none, resolved per authorization |
| Users, roles, FHIR Person links | [Users and Roles](./users.md) | `/admin/healthcare-users`, `/admin/roles`, `/admin/fhir-persons` |
| LDAP directories | [User Federation](./user-federation.md) | `/admin/user-federation` |
| Organizations | [Organizations](./organizations.md) | `/admin/organizations` |
| External identity providers | [Identity Providers](./identity-providers.md) | `/admin/idps` |
| FHIR and DICOM servers | [FHIR and DICOM Servers](./fhir-servers.md) | `/admin/fhir-servers`, `/admin/dicom-servers`, `/admin/capabilities` |
| MCP endpoint | [MCP Endpoint](./mcp-endpoint.md) | `/admin/mcp-endpoint` |
| User-Access Brands | [Branding](./branding.md) | `/admin/branding` |
| Monitoring, audit log, status | [Monitoring](./monitoring.md) | `/admin/monitoring`, `/admin/status` |
| Consent enforcement, webhooks, IAL | [Consent & IAL Enforcement](../fhir-proxy.md#_4-consent-ial-enforcement) | `/admin/consent` |
| Scope, role, audience and tenant enforcement modes | [Access posture](../fhir-proxy.md#access-posture) | `/admin/smart-access-control` |

The other sections (`/admin/auth-flows`, `/admin/client-policies`, `/admin/keycloak-config`, `/admin/smart-config`, `/admin/profile`, `/admin/restart`, `/admin/shutdown`) are listed with every route and its MCP tool in the [Admin API Reference](../admin-api.md).
