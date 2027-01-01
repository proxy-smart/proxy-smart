# SMART Apps

Register and manage SMART on FHIR OAuth clients. Each SMART app corresponds to a Keycloak client with SMART-specific attributes.

## API Endpoints

<!-- generated:admin-routes /admin/smart-apps -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/smart-apps/` | List SMART on FHIR Applications |
| `POST` | `/admin/smart-apps/` | Create SMART on FHIR Application |
| `GET` | `/admin/smart-apps/:clientId` | Get SMART on FHIR Application |
| `PUT` | `/admin/smart-apps/:clientId` | Update SMART on FHIR Application |
| `DELETE` | `/admin/smart-apps/:clientId` | Delete SMART on FHIR Application |
| `GET` | `/admin/smart-apps/:clientId/mappers` | List Client Protocol Mappers |
| `POST` | `/admin/smart-apps/:clientId/mappers` | Create Client Protocol Mapper |
| `PUT` | `/admin/smart-apps/:clientId/mappers/:mapperId` | Update Client Protocol Mapper |
| `DELETE` | `/admin/smart-apps/:clientId/mappers/:mapperId` | Delete Client Protocol Mapper |
| `POST` | `/admin/smart-apps/:clientId/mappers/audience` | Add Audience Mapper |
<!-- /generated:admin-routes -->

## App Registration

`POST /admin/smart-apps/` needs `clientId`, unique in the realm, and `name`. The other fields are optional; the ones most apps set are:

- `appType` and `clientType` (`public` or `confidential`), see [App Types](#app-types)
- `redirectUris`, the allowed OAuth callback URLs
- `launchUrl`, the URL an EHR or task launch opens
- `defaultClientScopes` and `optionalClientScopes`, or `scopeSetId` for a [scope set](./scope-management.md#scope-sets)
- `tokenEndpointAuthMethod`, and for `private_key_jwt` a `jwksUri` or `jwksString` (see [Federated JWT](../federated-jwt.md))
- `serverAccessType` and `allowedServerIds`, which FHIR servers the app may reach

## App Types

`appType` says whose behalf the app acts on, and that decides its grants:

| Type | `appType` | Acts as | Grants |
|------|-----------|---------|--------|
| EHR Launch | `ehr-launch` | the signed-in user, launched from within EHR context (patient already selected) | authorization code |
| Standalone Launch | `standalone-app` | the signed-in user; the app selects its own context | authorization code |
| Backend Service | `backend-service` | itself, with no user (`system/` scopes) | `client_credentials` (service account) |
| Agent | `agent` | the user signed in to the app calling it: it exchanges the token it is handed ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693)) and is recorded as the actor (`act`) while `sub` stays the user | token exchange; no service account, no login of its own |

An agent never holds a token without a user behind it, so it sees only what that user may see. `serviceAccountsEnabled` overrides the default in either direction.

### Resource servers

`resourceServer` is a separate question: whether tokens are issued *to* the app ([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)). Its client id must be its https URL, which becomes its `resource_url`. An MCP server that reads FHIR for the user is both: an `agent` that is also a `resourceServer`. Clients request tokens with `resource=<its URL>`, and it exchanges them with `resource=<FHIR base>`. Keycloak's exchange ignores `resource`, so the proxy maps it onto the client holding that `resource_url` (`audience`) and answers `invalid_target` when none does. Give such an agent `fhirUser` and `user/` scopes: `patient/` scopes need a launch patient that an exchanged token does not have.

## Client Configuration

The backend stores the full Keycloak client configuration and adds SMART-specific metadata:

- **PKCE enforcement**: `S256` for every client that runs the authorization code flow, as SMART App Launch 2 requires; `requirePkce: false` turns it off for one client
- **Lifetimes**: `accessTokenLifespan`, `clientSessionIdleTimeout` and `clientSessionMaxLifespan` in seconds override the realm defaults for this client
- **Web origins** (`webOrigins`): CORS origins for browser-based apps. Each entry is an exact origin, `http(s)://host[:port]` with no path, or `+` for the origins of the app's redirect URIs. `*` and wildcard hosts or ports are refused with a 400. At startup the backend logs a warning naming each registered client whose stored web origins do not follow this rule; it does not change them. A dynamically registered client gets the origins of its redirect URIs, allowed as soon as its registration answers
- **Logo URI** (`logoUri`): shown on consent screens and in the App Store
- **Who may sign in**: `allowedFhirUserTypes` (for example `Practitioner`) and `requiredRoles`, which a user must all hold. Anyone else is refused at sign-in and at the token endpoint. Empty means no restriction. An app that lists types without `RelatedPerson` does not let users [act for someone else](../fhir-proxy.md#acting-for-someone-else)
- **Registers new patients** (`registersPatients`): for a backend service that signs patients up. While consent is enforced, it may link a patient who has no Consent yet to their `Person` and record their first Consent. Off unless set. See [Registering new patients](../fhir-proxy.md#registering-new-patients)
- **Preferred identity provider** (`preferredIdentityProvider`): the brokered provider the app's users sign in with. Authorize requests that name none get `kc_idp_hint` for it, so users skip the provider choice and a silent sign-in (`prompt=none`) can reach that provider's session. Must name an enabled provider that signs people in; empty clears it. See [Identity Providers](identity-providers)
- **Required ACR** (`requiredAcr`): an `acr` the brokered provider must report for the sign-in, one the provider lists in its `acr_values_supported`. Authorize requests that name no `acr_values` ask the provider for it. The token endpoint only issues tokens whose `upstream_acr` claim matches, refreshes included. A Keycloak session that started with another sign-in method has to end before the app can be used. See [Identity Providers](identity-providers#how-the-user-signed-in-at-the-provider-upstream-acr)

## App Store

Publication and visibility are separate actions, which is what lets an app be pulled from view without losing its catalog entry:

| Action | Description |
|---|---|
| **Publish** | Make an app available in the app store catalog |
| **Unpublish** | Remove an app from the catalog |
| **Hide** | Hide an app from the catalog without removing it |
| **Show** | Restore visibility of a hidden app |

<!-- generated:admin-routes /admin/app-store -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/app-store/` | List App Store Apps |
| `POST` | `/admin/app-store/:appId/hide` | Hide App from Store |
| `POST` | `/admin/app-store/:appId/show` | Show App in Store |
| `POST` | `/admin/app-store/:appId/unpublish` | Unpublish App from Store |
| `POST` | `/admin/app-store/publish` | Publish App to Store |
<!-- /generated:admin-routes -->

## Dynamic Client Registration

Manages the RFC 7591 Dynamic Client Registration policy: which requirements and defaults apply to clients that register themselves at `/auth/register`. The policy can be viewed, updated, or reset to its factory defaults.

<!-- generated:admin-routes /admin/client-registration -->
| Method | Path | Summary |
|---|---|---|
| `POST` | `/admin/client-registration/reset-defaults` | Reset Client Registration Settings to Defaults |
| `GET` | `/admin/client-registration/settings` | Get Dynamic Client Registration Settings |
| `PUT` | `/admin/client-registration/settings` | Update Dynamic Client Registration Settings |
<!-- /generated:admin-routes -->

## Related

- [Scope Management](./scope-management.md): configure which scopes exist
- [Launch Context](./launch-context.md): where the patient, encounter and `fhirUser` an app receives come from
- [FHIR and DICOM Servers](./fhir-servers.md): the upstream servers apps reach

