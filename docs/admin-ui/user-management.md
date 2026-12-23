# Healthcare Users

Manage Keycloak users that participate in SMART on FHIR flows. Users created here get Keycloak accounts and can optionally be linked to FHIR Person/Practitioner resources and external identity providers.

## API Endpoints

<!-- generated:admin-routes /admin/healthcare-users -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/healthcare-users/` | List Healthcare Users |
| `POST` | `/admin/healthcare-users/` | Create Healthcare User |
| `GET` | `/admin/healthcare-users/:userId` | Get Healthcare User |
| `PUT` | `/admin/healthcare-users/:userId` | Update Healthcare User |
| `DELETE` | `/admin/healthcare-users/:userId` | Delete Healthcare User |
| `POST` | `/admin/healthcare-users/:userId/client-roles/:clientId` | Add Client Roles to User |
| `DELETE` | `/admin/healthcare-users/:userId/client-roles/:clientId/:roleName` | Remove Client Role from User |
| `GET` | `/admin/healthcare-users/:userId/federated-identities` | List Federated Identities |
| `POST` | `/admin/healthcare-users/:userId/federated-identities/:provider` | Link Federated Identity |
| `DELETE` | `/admin/healthcare-users/:userId/federated-identities/:provider` | Unlink Federated Identity |
| `POST` | `/admin/healthcare-users/:userId/realm-roles` | Add Realm Roles to User |
| `DELETE` | `/admin/healthcare-users/:userId/realm-roles/:roleName` | Remove Realm Role from User |
<!-- /generated:admin-routes -->

## Creating a User

Required fields:

- **Username** -- Keycloak login name, unique in the realm
- **Email** -- used for password resets and notifications
- **First name / Last name**

Optional fields:

- **Password** -- initial password; `temporaryPassword` makes the user change it at first sign-in
- **Enabled** -- whether the account is active immediately (default: on)
- **Email verified**
- **fhirUser** -- the FHIR resource the user acts as, such as `Practitioner/456` or `Patient/123`
- **FHIR Persons** -- Person resources to create and link, see [FHIR Person Links](#fhir-person-links)
- **Organization** -- the Keycloak organization the user belongs to
- **Realm and client roles** -- for example `practitioner`, or `proxy-smart-admin`, which administers the deployment

## Federated Identity Links

A user can be linked to external SAML or OIDC identity providers, so they sign in through those providers and keep a single Keycloak identity. Directory users come through [User Federation](./user-federation.md) instead.

Use the federated-identities endpoints to:
- List which providers a user is linked to
- Link a new provider (requires the external user ID and username)
- Unlink a provider

## FHIR Person Links

A user's `fhir_persons` attribute records which Person resource they are on each FHIR server. The console searches, creates and links those Persons through the admin API below, and the backend calls the FHIR server with its own service account: an admin console token is issued for the admin API, and the FHIR proxy refuses it. Links point at a Patient, Practitioner or RelatedPerson on the same server, and replacing them is refused with 409 when the Person changed since it was read.

<!-- generated:admin-routes /admin/fhir-persons -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/fhir-persons/:serverName` | Search FHIR Persons |
| `POST` | `/admin/fhir-persons/:serverName` | Create FHIR Person |
| `GET` | `/admin/fhir-persons/:serverName/:personId` | Get FHIR Person |
| `PUT` | `/admin/fhir-persons/:serverName/:personId/links` | Replace FHIR Person Links |
<!-- /generated:admin-routes -->

## Launch Contexts

Launch context is resolved during each authorization rather than stored on the user; see [Launch Context](./launch-context.md). The `fhirUser` attribute is the one context value kept on the user, and it decides which FHIR resource the user acts as.

## Roles

Roles are managed separately:

<!-- generated:admin-routes /admin/roles -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/roles/` | List All Roles |
| `POST` | `/admin/roles/` | Create Healthcare Role |
| `GET` | `/admin/roles/:roleName` | Get Healthcare Role |
| `PUT` | `/admin/roles/:roleName` | Update Healthcare Role |
| `DELETE` | `/admin/roles/:roleName` | Delete Healthcare Role |
| `GET` | `/admin/roles/:roleName/composites` | List Realm Roles Granted By A Composite |
| `POST` | `/admin/roles/:roleName/composites` | Grant Realm Roles Through A Composite |
| `DELETE` | `/admin/roles/:roleName/composites/:compositeName` | Revoke A Realm Role From A Composite |
| `GET` | `/admin/roles/clients/:clientId` | List Client Roles |
| `POST` | `/admin/roles/clients/:clientId` | Create Client Role |
| `GET` | `/admin/roles/clients/:clientId/:roleName` | Get Client Role |
| `PUT` | `/admin/roles/clients/:clientId/:roleName` | Update Client Role |
| `DELETE` | `/admin/roles/clients/:clientId/:roleName` | Delete Client Role |
<!-- /generated:admin-routes -->

## Organizations

Users can be members of Keycloak organizations; membership and per-organization branding are managed on the [Organizations](./organizations.md) page.

## Related

- [Identity Providers](./identity-providers.md) -- configure the external IdPs users can link to
- [Scope Management](./scope-management.md) -- what scopes apps can request on behalf of users
- [Launch Context](./launch-context.md) -- how launch context reaches a token
- [User Federation](./user-federation.md) -- LDAP directory connections, sync operations, and attribute mapping
