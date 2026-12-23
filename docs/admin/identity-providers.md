# Identity Providers

External identity providers (SAML, OIDC, social logins) are brokered through Keycloak, so users sign in with their existing institutional credentials.

## Adding a Provider

`POST /admin/idps/` takes:

| Field | Description |
|---|---|
| `alias` | Unique identifier for the provider, used in URLs |
| `displayName` | Name shown on the login page |
| `providerId` | Protocol: `saml`, `oidc`, `google`, `microsoft` and so on |
| `enabled` | Whether the provider is active |
| `trustEmail` | Trust email addresses from this provider without verification |
| `storeToken` | Store the provider's token for later use |
| `linkOnly` | Only link existing accounts; create no users |
| `hideOnLogin` | Leave the provider off the login page |
| `firstBrokerLoginFlowAlias` | Authentication flow for a user's first sign-in through the provider |
| `postBrokerLoginFlowAlias` | Authentication flow after each broker sign-in |
| `organizationIds` | The Keycloak organizations the provider is linked to. Users brokered through it join each as managed members. Saving replaces the links; an empty list removes them all. See [Organizations](./organizations.md) |

## Provider Configuration

The remaining settings live in the provider's `config` object and depend on its protocol. OIDC providers take the authorization, token, and logout URLs, a client ID and secret, the issuer and JWKS URL, and the scopes and PKCE method to request. SAML providers take the SSO service URL and entity ID, the signing and encryption certificates, and the NameID format and binding type.

Keys the API does not name are passed through to Keycloak unchanged, so a
provider can carry anything its type supports.

### Signing out and picking a different account

Proxy Smart signs users out with a server-side call to Keycloak, which carries no browser. So
for an OIDC provider the sign-out has to reach the provider server to server, or the provider's
session survives it and the next sign-in comes straight back as the same account.

| Key | Effect |
|---|---|
| `logoutUrl` | The provider's `end_session_endpoint` |
| `backchannelSupported` | Keycloak calls `logoutUrl` itself on sign-out instead of redirecting the browser there |
| `sendIdTokenOnLogout` | Passes the provider's id_token as `id_token_hint`, so a provider that keys its session on `sid` knows which one to end |
| `browserSignOut` | Set to `true` and the browser also passes through `logoutUrl` after a sign-out, with `client_id`, a `state` and `post_logout_redirect_uri` set to this proxy's `/auth/signed-out`. Register that URL with the provider first. It ends a provider session the server-to-server call cannot name: one whose Keycloak session already expired, or one started by a later sign-in at the provider. Applies to apps whose **preferred identity provider** is this one |
| `prompt` | Leave unset: Keycloak then forwards the app's own `prompt`. A fixed `select_account` or `login` makes every sign-in show the provider's form, even with a live session |
| `acceptsPromptNoneForwardFromClient` | Forwards an app's silent sign-in (`prompt=none`) to the provider when the request names it, instead of answering `login_required` at once |

### Silent sign-in across apps

A user signed in at the provider can open any app without a form when three things hold: the
provider forwards `prompt=none` (above), the request names the provider (`kc_idp_hint`, or the
app's **preferred identity provider**, see [SMART Apps](smart-apps)), and the first sign-in needs
no screen. For the last, a provider that verifies email ownership can use the
`trusted email first broker login` flow, which Proxy Smart creates in the realm at startup: it
creates a user for a new email and links a known one without asking. Assign it only to such a
provider, with `trustEmail` on.

### How the user signed in at the provider (upstream acr)

Keycloak forwards an app's `acr_values` to the brokered provider, but its own `acr` claim only
describes the local login, so it cannot say how the user signed in at the provider. At startup Proxy
Smart gives every user-facing OIDC provider an `upstream-acr-session-note` mapper, which copies the
`acr` the provider reports into the user session. The built-in `acr` client scope then emits it as
the `upstream_acr` claim. The claim lasts for that Keycloak session, so a silent sign-in
(`prompt=none`) and a refresh carry the same value. `UPSTREAM_ACR_VALUES` (unset by default) lists the
values advertised in `acr_values_supported`. Each one maps to a level of authentication that no
local flow reaches, so Keycloak's own `acr` never asserts it. To require one for an app, set its
**required ACR** (see [SMART Apps](smart-apps)).

## Claim Mappers

A user who authenticates through an external IdP arrives in Keycloak with only
the claims a mapper imports for them. That matters for SMART: `fhirUser` is read
from the Keycloak user by the token endpoint, the consent service and the
session resolver, so without an import mapper a brokered user cannot be launched
into a SMART app.

`GET /admin/idps/mapper-status` reports, per provider, whether the expected imports
are in place (`missingRequired`, `missingOptional`, and `misconfigured` for a mapper
that exists but differs, such as `syncMode` `IMPORT` where `FORCE` is expected), and
`GET /admin/idps/:alias/mapper-status` does so for one provider.
`POST /admin/idps/:alias/mappers/fix` provisions the missing ones and leaves existing
mappers alone. `GET /admin/idps/:alias/mapper-types` lists the mapper types the provider
supports with the properties each takes.

Expected imports:

| Mapper | Imports | Required |
|---|---|---|
| `fhirUser-import` | `fhirUser` claim → `fhirUser` user attribute | Yes |
| `organization-import` | `organization` claim → `organization` user attribute | No |

Both are provisioned with sync mode `FORCE`, so a change upstream propagates on
the user's next login. Creating a provider through the admin API
provisions them automatically; the fix route is for providers created
elsewhere and for repairing drift.

The mapper type used depends on the provider: Keycloak ships
`oidc-user-attribute-idp-mapper` for OIDC and `saml-user-attribute-idp-mapper`
for SAML, while social providers register their own variants. The proxy asks
Keycloak which types a provider supports and picks the matching one.

Two kinds of provider are exempt from these expectations, because no admin action
could make them healthy:

- Provider types Keycloak offers no claim-to-attribute mapper for, reported with `unsupported: true`.
- Machine trust anchors, reported with `userFacing: false`: providers configured with `supportsClientAssertions`,
  such as `proxy-smart-signing`. They federate signed client assertions for
  SMART Backend Services clients, so no user ever logs in through them and
  no user attribute is ever imported. See [Federated JWT](../federated-jwt.md).

## Connection Testing

`POST /admin/idps/:alias/test-connection` checks the provider's configuration without a real sign-in.

## Deleting

Deleting a provider also removes every user's link to it, and those users can no longer sign in through it.

## API Endpoints

<!-- generated:admin-routes /admin/idps -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/idps/` | List Identity Providers |
| `POST` | `/admin/idps/` | Create Identity Provider |
| `GET` | `/admin/idps/:alias` | Get Identity Provider |
| `PUT` | `/admin/idps/:alias` | Update Identity Provider |
| `DELETE` | `/admin/idps/:alias` | Delete Identity Provider |
| `GET` | `/admin/idps/:alias/mapper-status` | Get Mapper Status For Provider |
| `GET` | `/admin/idps/:alias/mapper-types` | List Identity Provider Mapper Types |
| `GET` | `/admin/idps/:alias/mappers` | List Identity Provider Mappers |
| `POST` | `/admin/idps/:alias/mappers` | Create Identity Provider Mapper |
| `PUT` | `/admin/idps/:alias/mappers/:mapperId` | Update Identity Provider Mapper |
| `DELETE` | `/admin/idps/:alias/mappers/:mapperId` | Delete Identity Provider Mapper |
| `POST` | `/admin/idps/:alias/mappers/fix` | Provision Missing Identity Provider Mappers |
| `POST` | `/admin/idps/:alias/test-connection` | Test Identity Provider Connection |
| `GET` | `/admin/idps/count` | Get Identity Providers Count |
| `GET` | `/admin/idps/mapper-status` | Get Identity Provider Mapper Status |
<!-- /generated:admin-routes -->

## Common Use Cases

The usual case is enterprise SSO: a hospital's Active Directory connected over SAML or OIDC so clinicians keep their existing credentials. Patient-facing deployments often add social login through Google or Apple alongside it, and a multi-organization realm can link each organization to its own provider. Keycloak's brokering flows allow chaining several providers where the trust path is indirect.

In every one of these, the `fhirUser` import mapper is what turns a brokered identity into something that can launch a SMART app.
