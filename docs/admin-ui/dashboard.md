# Dashboard

The admin dashboard is the landing page after signing in. It shows system status and links to every management section.

## Navigation

| Section | Contains |
|---------|----------|
| SMART Apps | Registered apps, the [App Store](./smart-apps.md), Dynamic Client Registration settings |
| Users | [Healthcare users](./user-management.md) and [User Federation](./user-federation.md) |
| Roles | Realm and client roles |
| Servers | [FHIR servers](./fhir-servers.md) and [DICOM servers](../dicomweb-proxy.md) |
| Identity Providers | [External SAML and OIDC providers](./identity-providers.md) |
| SMART Config | [Scopes, scope sets and protocol mappers](./scope-management.md), consent enforcement, access control |
| Monitoring | [OAuth, FHIR proxy, sign-in, email and consent activity and the audit log](./monitoring.md) |
| Door Management | Physical access, shown only when the deployment has a facility service |
| AI Tools | [The MCP endpoint](./ai-tools.md) |
| Branding | [User-Access Brand configuration](./branding.md) |
| Organizations | [Keycloak organizations](./organizations.md) |
| Auth Flows | Keycloak client authentication flows |
| Tenants | Tenant realms, shown only on a multi-realm platform deployment |

Each admin can hide Auth Flows, AI Tools, Branding, Door Management and Organizations from their own navigation.

## Authentication

The Admin UI signs in with the authorization code flow and PKCE through `/auth/authorize`, as its own browser client (`admin-ui`, or `KEYCLOAK_ADMIN_UI_CLIENT_ID`). The admin API accepts a token issued to that client or to the admin service account (`KEYCLOAK_ADMIN_CLIENT_ID`). Admin access follows the roles described in [The `proxy-smart-admin` role](../keycloak-features.md#the-proxy-smart-admin-role).
