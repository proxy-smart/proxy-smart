# SMART App Launch 2.2.0 Checklist

Implementation status of the [HL7 SMART App Launch](https://hl7.org/fhir/smart-app-launch/) requirements in Proxy Smart, checked against the code and against the Inferno runs described in [Compliance Reports](./compliance-reports.md). A box is ticked only where the behaviour exists in code and, where Inferno covers it, passes there. Paths are relative to the repository root.

The proxy sits in front of Keycloak and one or more FHIR servers. Keycloak authenticates users and issues tokens; the proxy owns the SMART surface: discovery, the authorize and token endpoints, launch context, introspection, and scope enforcement on FHIR requests.

## Conformance evidence

Inferno `smart_app_launch_test_kit` v1.0.0, suite `smart_stu2_2`, on 2026-10-13:

| Stage | Target | Result |
|---|---|---|
| `dev` | Local CI stack | 95 passed, 0 failed, 7 omitted of 102 |
| `beta` | Deployed VPS | 102 passed, 0 failed, 0 omitted of 102 |

The seven tests omitted on `dev` are the TLS checks, which do not apply to the plain-HTTP CI stack. Deployed stages run them, and beta passes all seven: it accepts TLS 1.2 and refuses 1.0 and 1.1. The four groups run are Standalone Launch, Token Introspection, Backend Services and EHR Launch. Production runs a read-only consent-enforcement probe rather than the suite; see [testing/README.md](https://github.com/proxy-smart/proxy-smart/blob/develop/testing/README.md).

## Discovery

`.well-known/smart-configuration` is served per FHIR server at `/{name}/{server}/{version}/.well-known/smart-configuration`, built by `backend/src/lib/smart-config.ts`.

- [x] `authorization_endpoint`, `token_endpoint`, `introspection_endpoint`, `registration_endpoint`, all absolute proxy URLs (SMART 2.1 absolute-URL rule)
- [x] `capabilities`, `scopes_supported` (both overridable with `SMART_CAPABILITIES` / `SMART_SCOPES_SUPPORTED`)
- [x] `code_challenge_methods_supported` with `S256` and never `plain`, in every discovery document
- [x] `grant_types_supported`, `response_types_supported`, `token_endpoint_auth_methods_supported` and `token_endpoint_auth_signing_alg_values_supported` list only what works through the proxy: its own supported list (`PROXY_OAUTH_SUPPORT` in `backend/src/lib/oidc-discovery.ts`) intersected with Keycloak's. That is `authorization_code`, `refresh_token`, `client_credentials`, token exchange and `device_code`; response type `code`; `client_secret_basic`, `client_secret_post`, `private_key_jwt` and `none`; and `RS`, `PS` and `ES` 256/384/512, the algorithms the proxy verifies client assertions with. Keycloak's `implicit`, `password`, CIBA, UMA, hybrid response types, `client_secret_jwt`, `tls_client_auth`, `HS*` and `EdDSA` are left out. `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server` advertise the same lists, and the OIDC document filters the introspection and revocation auth methods likewise
- [x] `scopes_supported` names only scopes that exist as Keycloak client scopes, without Keycloak's plumbing (`web-origins`, `roles`, `acr`, `microprofile-jwt`, `basic`, `service_account`, `resource-indicators`). The advertised SMART scopes, the v2 wildcards such as `patient/*.rs` included, are created in Keycloak at startup (`backend/src/lib/smart-scope-provisioning.ts`), so the spec's example requests do not fail with `invalid_scope`
- [x] `issuer` (Keycloak's realm issuer) only when `sso-openid-connect` is advertised, as the spec requires; `jwks_uri` is Keycloak's key set. See [Issuer identifiers](#issuer-identifiers)
- [x] An unknown FHIR server or a FHIR version the proxy does not serve answers `404` with a JSON error, and an unreachable Keycloak answers `503` with `{"error":"temporarily_unavailable"}`; every answer is `application/json`
- [x] `end_session_endpoint` (proxy `/auth/logout`) when Keycloak offers one. Without an `id_token_hint`, or with a `post_logout_redirect_uri` the client did not register, the user gets Keycloak's logout confirmation
- [x] `user_access_brand_bundle` and `user_access_brand_identifier` (SMART 2.2, RECOMMENDED)
- [x] `revocation_endpoint`, the proxy's `/auth/revoke`, also in the OAuth and OIDC discovery documents and the CapabilityStatement `oauth-uris` extension
- [x] `management_endpoint`: the consent app when one is configured (a SMART app chosen in the consent settings, else a consent app served under `/apps/`, else the `appUrl` setting or `CONSENT_APP_URL`), where the user sees and revokes the apps they authorized; left out when no consent app is configured
- [x] `associated_endpoints` (SMART 2.1, experimental): the proxy's App State endpoint, with `capabilities: ["smart-app-state"]`, emitted only while `smart-app-state` is among the capabilities
- [x] `smart-imaging-access` ([SMART Imaging Access](https://build.fhir.org/ig/argonautproject/smart-imaging/), a draft) on the FHIR server whose ImagingStudies decide access to the images, while a DICOM server is configured and that FHIR server declares ImagingStudy search. See [DICOMweb Proxy](dicomweb-proxy#smart-imaging-access)
- [ ] SMART 2.2 reserves simple capability strings for HL7 and asks other organizations for full URIs. `smart-imaging-access` is the string the draft itself defines, so it is advertised as the draft writes it

### Issuer identifiers

The proxy origin is the issuer of its RFC 8414 metadata and of the RFC 9207 `iss`; Keycloak's realm issuer is the `issuer` in `.well-known/smart-configuration`, since it signs the `id_token`. See [Issuer identifiers](./oauth-authentication.md#issuer-identifiers).

### Capabilities advertised by default

- [x] `launch-ehr`, `launch-standalone`
- [x] `authorize-post`: `POST /auth/authorize` takes the same parameters as a form body and runs the same handler as `GET`
- [x] `client-public`, `client-confidential-symmetric`, `client-confidential-asymmetric`
- [x] `sso-openid-connect`
- [x] `context-ehr-patient`, `context-ehr-encounter`, `context-standalone-patient`, `context-standalone-encounter`
- [x] `context-banner`, `context-style`: `need_patient_banner` and `smart_style_url` are returned when the EHR launch supplies them
- [x] `permission-offline`, `permission-online`, `permission-patient`, `permission-user`, `permission-v1`, `permission-v2`
- [x] `smart-app-state` (SMART 2.1, experimental), see App State below

## Authorization

### EHR launch

- [x] `POST /auth/launch` mints a signed launch code for an authenticated caller, carrying patient, encounter, fhirUser, intent, `fhirContext`, `need_patient_banner` and `smart_style_url` (`backend/src/routes/auth/oauth/launch.ts`)
- [x] A patient may name only their own record, and a practitioner only a patient whose Consent lets them read the record with the app being launched, decided as a read of the Patient on the launch's server (`backend/src/lib/launch-authorization.ts`)
- [x] Every code is bound to a client: `POST /auth/launch` requires `clientId`, a Task launch takes the client of the matched app, and `/auth/authorize` refuses a code bound to no client or to another one (`packages/auth/src/authorize-interceptor.ts`)
- [x] A code is single use within its TTL: its `jti` is spent by the first authorization request that passes validation, in the store that holds client-assertion `jti`s, so it is shared across nodes through PostgreSQL (`backend/src/lib/cache/jti-replay-cache.ts`)
- [x] `aud` equals the launch's `iss`: a code minted with an `iss` (optional on `POST /auth/launch`, always set by a Task launch) carries that FHIR base, and an authorization request whose `aud` names another one gets `invalid_target`
- [x] A patient and an encounter in the same launch context are checked when the code is bound to a FHIR server: the Encounter is read through the proxy with the caller's token and must have that patient as `subject` (`backend/src/lib/launch-encounter.ts`). A code minted without `iss` is not checked, since the proxy cannot tell which server the EHR means
- [x] `fhirContext` input follows the SMART rules or is refused with `400`: every item has `reference`, `canonical` or `identifier`; `role` is never empty and is an absolute URI unless it is `launch`; Patient and Encounter appear only with a role other than `launch` (`packages/auth/src/fhir-context.ts`)
- [x] The context reaches the token response
- [x] An invalid, expired or spent `launch` value, or one minted for another client, is refused: `error=invalid_request` with an `error_description`, `state` and RFC 9207 `iss` on the client's registered `redirect_uri`, or a `400` when that `redirect_uri` is not registered for the client

The EHR builds the app's launch URL with `iss` and `launch`; the proxy does not.

### Standalone launch

- [x] Patient picker for `launch/patient` (`packages/patient-picker`, routes in `backend/src/routes/auth/oauth/context-selection.ts`)
- [x] A `patient/` resource scope triggers the same handling as `launch/patient`. SMART lets the EHR either refuse such a request or infer the scope; the proxy infers it (`hasPatientCompartmentScope` in `@proxy-smart/auth`)
- [x] Encounter picker for `launch/encounter` (`packages/auth/src/encounter-selection.ts`, routes `GET /auth/encounter-search` and `POST /auth/encounter-select`). Once the patient is settled, by the patient picker or from a Patient `fhirUser`, the picker offers that patient's encounters from `Encounter?patient=<id>&_sort=-date`, at most 50, and the chosen id reaches the token response as `encounter`. Only an encounter the search returned is accepted. A patient with no encounters, or a search that failed, may proceed without one
- [x] `launch/encounter` alone also starts patient selection, since the encounter has to belong to a patient
- [x] The patient submission is refused unless the callback gate cleared the session for the picker, so a session key cannot name an arbitrary patient
- [x] A patient is established whenever the request needs one (`launch/patient` or a `patient/` scope), also for an EHR launch whose code names no patient: a practitioner gets the patient picker, including a Person resolved to or chosen as a Practitioner. Anyone else, a Person whose links name no usable identity, and `prompt=none` (which cannot show a picker) are refused (`packages/auth/src/launch-gate.ts`)
- [x] A launch whose identity is only resolved at the token endpoint (a Person read that failed, or a user the callback could not identify) and that still has no patient there gets `invalid_grant` instead of a patient-level token without a patient (`backend/src/routes/auth/oauth/token.ts`). Keycloak has already issued its tokens at that point; they are discarded unseen

The encounter step is skipped under `prompt=none`, and when the patient is only resolved at the token endpoint (a Person `fhirUser` with no identity chosen at the callback). The token then carries no `encounter`, which the spec allows, since providing requested context is a SHOULD for the EHR.

### Authorization request

- [x] `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`
- [x] `aud` (or RFC 8707 `resource`) is required when the request carries a SMART launch or resource scope, and must be the base of a configured FHIR server (`{BASE_URL}/{name}/{server}/{version}`, a trailing slash aside), the MCP endpoint or an allowed external audience. A missing `aud` gets `invalid_request` and an unknown one `invalid_target` (RFC 8707), both decided after the `redirect_uri` is known to be registered
- [x] PKCE: every authorization request needs a `code_challenge` with `code_challenge_method=S256`. A missing challenge, `plain`, a missing method (which RFC 7636 reads as `plain`) or a challenge that cannot be a SHA-256 digest gets `invalid_request`. Keycloak verifies the `code_verifier` at the token endpoint for every code issued with a challenge, whatever the client's own PKCE setting (`packages/auth/src/pkce.ts`)
- [x] Keycloak agrees: every client created through the admin API or dynamic registration that runs the authorization code flow gets `pkce.code.challenge.method=S256` unless the admin API is told `requirePkce: false`, an update can set or clear it, and every seeded public client in `keycloak/realm-export.json` requires it
- [x] Refusals by the authorization server go back to the client as RFC 6749 §4.1.2.1 redirects with `error`, `error_description`, `state` and RFC 9207 `iss` whenever the `redirect_uri` is registered: bad PKCE, a missing or unknown `aud`, a bad launch code, the picker refusals (`access_denied`, with `error_uri` set to `PATIENT_ONBOARDING_URL` for an account linked to no record), `interaction_required` under `prompt=none`, and an identity or encounter the session never offered. The launch session ends with the refusal. An HTML page or a JSON error remains only where no registered redirect is known: a missing or expired session, or an unregistered `redirect_uri`
- [x] Redirect URIs match exactly, or by a single trailing Keycloak `*` wildcard. A wildcard match keeps the registration's origin after URL parsing, carries no userinfo and stays under the registered path once dot segments are resolved; a port wildcard (`http://localhost:*`) is honoured only for loopback hosts (`packages/auth/src/redirect-uri.ts`)
- [x] Dynamic registration accepts only fixed, fully specified `redirect_uris`: no `*`, no fragment, and `https` unless the host is loopback (`localhost`, `127.0.0.1`, `[::1]`)
- [x] A browser app on any http(s) origin can call `POST /auth/register`. Registering is how its origin becomes allowed, so the endpoint cannot ask for an allowed origin first. The response names the caller's origin but never sends `Access-Control-Allow-Credentials`, which the proxy sends only to origins in `CORS_ORIGINS` or a registered client's web origins. The origins of the new client's redirect URIs are allowed as soon as the registration answers, so its next call to the token endpoint passes CORS (`backend/src/lib/cors-origins.ts`)
- [x] Fixed, fully specified redirect URIs only: dynamic registration refuses wildcards, and the seeded realm clients (`keycloak/realm-export.json`) register each start page and callback in full. The one exception is `mcp-client`, whose desktop tools listen on a loopback port the system picks (RFC 8252 §7.3)
- [x] RFC 9207 `iss` on the callback: the proxy origin, see Issuer identifiers

### Token endpoint

- [x] Authorization code, refresh token, client credentials and RFC 8693 token exchange, forwarded to Keycloak (`backend/src/routes/auth/oauth/token.ts`)
- [x] Confidential symmetric clients authenticate with `client_secret_basic` or `client_secret_post`; the HTTP Basic header is passed to Keycloak unchanged
- [x] `private_key_jwt` assertions are verified by the proxy (iss = sub, `aud` = the RFC 8414 issuer as RFC 10070 requires or the proxy token endpoint as SMART 2.2 does, and nothing besides it, `exp` at most five minutes out, `jti` not reused, signature against the client's registered JWKS) and re-signed for Keycloak (`backend/src/routes/auth/backend-services.ts`). A `jti` is spent only once its signature verifies
- [x] For a code the proxy intercepted, the app's own `redirect_uri` is compared by the proxy, since Keycloak only saw the proxy callback: a different `redirect_uri`, none, or another `client_id` is refused with `invalid_grant` before Keycloak is asked. A token request naming the proxy callback itself as `redirect_uri` is refused the same way (`verifyCodeRedemption` in `packages/auth/src/token-enricher.ts`)
- [x] Launch context added to the response: `patient`, `encounter`, `fhirContext`, `need_patient_banner`, `smart_style_url`, `intent`, `tenant`
- [x] The launch context survives a refresh: it is stored by the refresh token's `jti` too, and a `refresh_token` grant Keycloak accepted returns it again (scope-gated against the refreshed scope) and binds it to the new access and refresh tokens, so introspection and patient confinement keep working (`backend/src/routes/auth/oauth/token-launch-context.ts`)
- [x] `fhirUser` made absolute against the FHIR server the authorization's `aud` named, and returned only when `openid` and `fhirUser` were both granted. A Person reference resolves to its Patient link for a patient-facing client and to its Practitioner link otherwise
- [x] `scope` is the scope Keycloak granted; no claim rewrites it
- [x] `authorization_details` (RFC 9396) listing only the FHIR servers the token's `aud` is bound to, by the rules FHIR requests are held to, with `fhirVersions` as version codes such as `4.0.1`. A launch `patient` is set on the entry for the server the authorization was requested for, and other servers are left out of such a token so none inherits that logical id, as SMART Imaging Access requires (`generateAuthorizationDetails` in `backend/src/routes/auth/oauth/shared.ts`)
- [x] `Cache-Control: no-store` and `Pragma: no-cache`
- [x] Errors are RFC 6749 §5.2 bodies with `no-store` on `/auth/token`, `/auth/introspect`, `/auth/revoke`, `/auth/register` and `/auth/device`: a request that fails schema validation or cannot be parsed answers `400 invalid_request` (`invalid_client_metadata` at `/auth/register`), an unexpected failure `500 server_error` (`backend/src/lib/oauth-errors.ts`)
- [x] `jku` in client assertions: when present it must equal the client's registered JWKS URL, else `invalid_client`; the `jku` URL itself is never fetched
- [x] Key selection follows the asymmetric profile's step 3: the header must carry a `kid`, and exactly one key may match it with a `kty` (and `crv`) that fits the algorithm, a `use` of `sig` and no conflicting `alg`. No match, or more than one, is `invalid_client`; there is no fallback to the first key (`backend/src/lib/client-jwks.ts`)
- [x] Assertions are accepted only for `RS384` and `ES384` by default, independent of the header; `CLIENT_ASSERTION_ALGORITHMS` widens the list, and `token_endpoint_auth_signing_alg_values_supported` advertises the same list

### Access FHIR API

- [x] The resource server validates the token (signature, issuer, expiry, revocation) and that its scopes cover the request (see Scopes)
- [x] "The resource server also validates that the `aud` parameter associated with the authorization matches the resource server's own FHIR endpoint": a FHIR request's token is bound to the server it reaches when its `aud` holds that server's FHIR base (route base, RFC 8707 resource URL or upstream base, exact match) or the resource client whose `resource_url` is that base, narrowed to it. A token for another FHIR server, or for another client of the realm, is refused with `401 invalid_token` under `FHIR_AUDIENCE_ENFORCEMENT=enforce` and logged with the reason under `audit-only` (`backend/src/lib/fhir-audience-binding.ts`)
- [x] Audience binding enforced by default: `FHIR_AUDIENCE_ENFORCEMENT` defaults to `enforce` (`backend/src/lib/access-posture.json`); a deployment that still holds tokens issued with `aud: account` can set `audit-only`
- [x] A SMART app's server restriction (`serverAccessType` `selected-servers` or `user-person-servers`, `allowedServerIds`) holds on every FHIR request its tokens make, batch and transaction entries included; `403 server_not_permitted` otherwise, `503` when Keycloak cannot be asked (`backend/src/lib/client-server-access.ts`)

## Scopes

- [x] SMART v2 resource scopes `patient/`, `user/`, `system/` with `cruds` (`backend/src/lib/smart-access-control.ts`, parsed in `backend/src/lib/smart-scope-grants.ts`)
- [x] SMART v1 `read`, `write` and `*`, accepted at enforcement as `rs`, `cud` and `cruds`
- [x] "Valid suffixes are a subset of the in-order string `.cruds`": an out-of-order or repeated suffix (`.sr`, `.dus`, `.rr`) grants nothing, and the admin API refuses to create such a scope (`SMART_SCOPE_PATTERN`, `isSMARTScope`)
- [x] Interactions mapped to permissions as the spec's table does: read, vread and instance history are `r`; GET search, `POST _search`, type-level history and system-level history are `s`; POST is `c`; PUT and PATCH are `u`; DELETE and `$erase` are `d`
- [x] Enforcement defaults to `enforce`; `audit-only` logs and allows
- [x] A search or history across all resource types at the server base (`[base]?_type=`, `POST [base]/_search`, `[base]/_history`) needs an unconstrained wildcard search scope such as `system/*.rs`, and an authenticated caller. A paging link (`?_getpages=`) is served only to the user and client whose search it continues (`backend/src/lib/cache/page-cursor-cache.ts`)
- [x] `_include` and `_revinclude` (with `:iterate`) need an unconstrained `r` or `s` scope for every type they return, in the URL or the form body of a `POST _search`. An include that does not name the type it returns (`Observation:subject`, `*`) is refused unless the token holds an unconstrained wildcard read scope (`backend/src/lib/smart-include-access.ts`)
- [x] A compartment search such as `Patient/123/Observation` is judged by the type it returns, so it needs an `Observation` scope
- [x] Batch Bundles: each entry runs through the same per-request pipeline as a single request (operation policy, consent, tenant isolation, scopes, patient compartment, capability normalisation) and the answer is a `batch-response`. A refused entry carries an OperationOutcome and does not fail the others (`backend/src/lib/fhir-bundle-access.ts`, `backend/src/lib/fhir-request-pipeline.ts`)
- [x] Transaction Bundles: every entry gets the same decisions. One refusal refuses the transaction with an OperationOutcome naming the entry; an admitted transaction is forwarded upstream unchanged. A search the compartment, tenant or scope constraint would have to narrow is admitted only when the narrowing is already in its query
- [x] Bundle bodies are validated: a JSON Bundle of type `batch` or `transaction`, at most `FHIR_BUNDLE_MAX_ENTRIES` entries (default 100), each with `request.method` and a `request.url` relative to, or absolute against, the proxy base
- [x] v2 scopes with search-parameter constraints (`patient/Observation.rs?category=...|laboratory`, `backend/src/lib/smart-scope-constraints.ts`). A search gets the constraint added (several constrained scopes on one parameter become a FHIR OR), a read by id is checked upstream with `_id` plus the constraint, a create or update is checked against the body, and an update or delete against the stored resource. An unconstrained scope for the same type grants full access. Patch, conditional writes, history, operations, `_include` and `_revinclude` are refused under a constrained scope, as is any constraint the proxy or the upstream server cannot evaluate
- [ ] Constraints on writes are evaluated locally only for common token parameters (`category`, `code`, `status`, `clinical-status`, `verification-status`, `intent`, `type`, `class`, `identifier`, `gender`, `priority`, `criticality`); anything else refuses the write
- [x] Issuing constrained scopes end to end: a client scope named with a `?` suffix is granted by a live Keycloak and enforced on every node (`backend/test/adversarial/granular-scopes.test.ts`); Inferno does not cover it
- [x] `launch`, `launch/patient`, `launch/encounter`, `openid`, `fhirUser`, `profile`, `offline_access`, `online_access`
- [x] `online_access` gets Keycloak's session-bound refresh token, which stops working once the user's SSO session ends (30 minutes idle, 10 hours at most in the shipped realm). `offline_access` gets an offline token, which outlives the session and needs the `offline_access` realm role. A refresh token is also issued when neither scope is requested, which SMART allows

### Patient compartment

A grant through a `patient/` scope can be narrowed to the token's patient, controlled by `ROLE_BASED_FILTERING_MODE`:

- `enforce` narrows searches to the patient (`_id=<id>` for Patient searches), refuses cross-patient reads, and refuses a patient-scoped token that carries no patient
- `audit-only` evaluates the same decisions, upstream ownership checks included, logs what `enforce` would change and changes nothing, for a `patient/` grant and a user who is a patient alike. This is the code default; the beta deployment and the compliance CI run `enforce`
- `disabled` turns the filter off

Each deployment declares its mode in its environment rather than inheriting the code default.

- [x] Reads cover every type in the FHIR R4 Patient CompartmentDefinition (`backend/src/lib/patient-compartment/definition.ts`), each narrowed by its own search parameter (`patient`, or `subject`, `member`, `actor` where R4 has no `patient`), including `Appointment`, `Composition`, `List`, `Provenance`, `Claim`, `ExplanationOfBenefit`, `EpisodeOfCare`, `RelatedPerson`, `AdverseEvent` and `DeviceUseStatement`. The configurable `PATIENT_SCOPED_RESOURCES` list is gone
- [x] Server-base searches and history (`[base]?_type=`, `[base]/_history`, `POST [base]/_search`, base operations) and type-level history and operations on compartment types (`Observation/_history`, `Patient/$everything`) are refused, since no search parameter can confine them; an instance operation checks ownership first, whatever its method
- [x] The answer to a patient-confined read is checked as well, on every page: an included resource, or one of a type no search parameter narrows, is returned only when it is the patient's or nobody's (docs/fhir-proxy.md, Answers)
- [x] Searches sent as `POST [type]/_search` are narrowed like `GET` searches, through the URL
- [x] `Patient.link`: "the server documentation SHALL describe its authorization behavior". Linked and merged Patient records are not part of the compartment; the grant reaches the one patient its context names, by id (docs/fhir-proxy.md, Linked Patients)
- [x] Writes stay in the patient's compartment, per the FHIR R4 Patient CompartmentDefinition (`backend/src/lib/patient-compartment/`): a create's body, an update's stored resource and new body, a patch's stored resource and a delete's stored resource must reference the in-context patient and no other patient. A patch may not touch `id` or a compartment element. Types outside the compartment, unresolvable references, non-JSON bodies, conditional and cascading writes are refused. The same rule confines a user who is a patient and write entries in batch and transaction Bundles

## fhirContext and fhirUser

- [x] `fhirContext` with `reference` entries (SMART 2.1)
- [x] `fhirContext` with `canonical` and `identifier` entries, plus `type` and `role` (SMART 2.2)
- [x] The SHALL rules on `fhirContext` items are enforced where launch context enters the proxy (see EHR launch)
- [x] `PractitionerRole` as `fhirUser` (SMART 2.1), kept for clinician-facing clients
- [x] A `fhirUser` is read as one of the types SMART allows: `Patient`, `Practitioner`, `PractitionerRole`, `RelatedPerson`, `Person` (`backend/src/lib/patient-context.ts`)
- [x] A `RelatedPerson` sign-in gets the patient it acts for as launch context and is confined to that patient while the relation is active (`backend/src/lib/related-person.ts`)
- [x] Introspection returns the absolute `fhirUser` of the token response, not the raw claim
- [ ] The `fhirUser` claim inside the `id_token` is Keycloak's raw user attribute and may be relative; only the token response and introspection values are made absolute. The proxy cannot re-sign Keycloak's `id_token`, and the attribute names no FHIR server, so an absolute value is only well defined for a single-server deployment

## Token introspection

`POST /auth/introspect` (`backend/src/routes/auth/oauth/introspection.ts`) proxies Keycloak's RFC 7662 endpoint.

- [x] The caller authenticates as a resource server, with HTTP Basic, `client_secret` in the body, or a `private_key_jwt` assertion that the proxy verifies and re-signs as at the token endpoint. A request without credentials gets `401 invalid_client`
- [x] Keycloak decides `active` for that caller, so a token is active only for a resource server in its audience
- [x] A SMART app or backend service may instead send its bearer token, as the spec requires of an access-controlled endpoint. The token must validate and carry the introspection scope (`token-introspection`, set with `SMART_INTROSPECTION_SCOPE`, created as a Keycloak client scope at startup and assigned to the clients allowed to introspect). Such a caller may introspect any client's token, so the proxy asks Keycloak as its own introspection client, which is exempt from Keycloak's audience check. A token that does not validate gets `401 invalid_token`, one without the scope `403 insufficient_scope`
- [x] The response repeats the token response's launch context: `patient`, `encounter`, `fhirUser`, `fhirContext`, `intent`, `need_patient_banner`, `smart_style_url`, `tenant`, and the `act` chain of an exchanged token. It is stored whenever any of them was in the token response, so `intent` or `tenant` alone come back too
- [x] `scope` is the scope of the token response
- [x] That context is shared through PostgreSQL when `DATABASE_URL` (or the `PG*` parts) is set, so any node answers for a token another node issued (`backend/src/lib/token-context-store.ts`). Without a database it is held per process, and a multi-node deployment needs sticky routing

## Token revocation

`POST /auth/revoke` (`backend/src/routes/auth/oauth/revocation.ts`) proxies Keycloak's RFC 7009 endpoint.

- [x] A confidential client authenticates with HTTP Basic (passed through unchanged), `client_secret`, or a `private_key_jwt` assertion that the proxy verifies and re-signs; a public client sends only `client_id`. A request naming no client gets `401 invalid_client`
- [x] An unknown, invalid or expired token answers `200` (RFC 7009 §2.2); a token issued to another client is refused by Keycloak
- [x] A revoked access token's launch context is dropped, and the proxy's local token validation refuses its `jti` until it would have expired. A revoked refresh token's context goes too, so no later refresh can carry it
- [x] The revoked-`jti` list reaches every node through PostgreSQL when a database is configured, within five seconds; without one it is per-process, and other nodes accept a revoked access token until it expires

## Backend Services

- [x] `client_credentials` with `private_key_jwt` signed RS384 or ES384, as the registered key allows, validated as described under Token endpoint
- [x] Client keys from a registered JWKS URL or inline JWKS. A JWKS URL is fetched with an SSRF guard, `Accept: application/json`, a timeout (`JWKS_FETCH_TIMEOUT_MS`) and no redirect following, since a redirect target would skip the guard
- [x] A fetched JWKS is cached no longer than its `Cache-Control` allows: `max-age` or `s-maxage`, nothing for `no-store`, `no-cache` or `max-age=0`, `JWKS_CACHE_TTL_MS` when the header is absent, capped at `JWKS_CACHE_MAX_TTL_MS`
- [x] An unknown `kid` reloads the client's keys once before failing, so a rotated key works at once; the reload is limited to one per client per `JWKS_REFETCH_MIN_INTERVAL_MS`
- [x] Access tokens for clients with a service account live 300 seconds by default (`BACKEND_SERVICE_TOKEN_LIFESPAN`), set as the client's `access.token.lifespan` when created through the admin API or dynamic registration; an explicit lifespan wins. The seeded `ai-assistant-agent` and `inferno-backend-services` clients carry 300
- [x] Dynamically registered backend services (keys plus `client_credentials`) authenticate with `federated-jwt` bound to the proxy signing IdP, like admin-created ones, so the proxy-signed assertion is accepted. Both paths build these attributes through `clientSecurityAttributes` (`backend/src/routes/admin/smart-apps/client-config.ts`)
- [x] A registration with `grant_types: ["client_credentials"]` needs no redirect URI and gets no authorization code flow and no refresh token grant
- [x] `system/` scopes, enforced on every FHIR request; `$export` requires one (`backend/src/lib/fhir-operation-policy.ts`)

## User-access Brands

- [x] Brand Bundle at `/branding.json` (`backend/src/lib/brand-bundle.ts`, resources in `backend/src/lib/brand-resources.ts`)
- [x] `Bundle.timestamp` is the time the content last changed, and every entry carries `meta.lastUpdated`. A content hash per resource is recorded in the admin-config store (PostgreSQL when configured), and a timestamp moves only when its hash does, so rebuilds, restarts and other nodes report the same time
- [x] Weak `ETag` derived from the content, stable across rebuilds. `If-None-Match` is compared weakly against every listed tag and `*`; the `304` carries `ETag`, `Cache-Control` and `Last-Modified`
- [x] `user_access_brand_identifier` in `.well-known/smart-configuration` and the primary Organization's identifier come from the same runtime brand config. An organization brand is identified by its own `identifier` or `website`, or not at all, and an identifier that repeats one already in the bundle is dropped, so the advertised identifier matches exactly one Organization
- [x] Customer-supplied identifiers: both `system` (default `urn:ietf:rfc:3986`) and `value` are configurable through `BRAND_IDENTIFIER_SYSTEM` / `BRAND_IDENTIFIER` and the admin branding routes
- [x] Organization entries with the `organization-brand` (logo and its license) and `organization-portal` extensions, from `BRAND_*` settings and the admin branding routes (`backend/src/routes/admin/branding.ts`). `brandBundle` is not emitted, since it would only point at this same bundle
- [x] More than one portal: `additionalPortals` (or `BRAND_ADDITIONAL_PORTALS`) adds an `organization-portal` extension per portal, each listing its own endpoints
- [x] Must-Support address, including `address.line` (`addressLine`, one line per row), published when any address part is set
- [x] One Endpoint per registered FHIR server, named after the server, with `endpoint-fhir-version`, connection type `hl7-fhir-rest`, and a `contact` URL where developers configure access (`developerUrl` / `BRAND_DEVELOPER_URL`, default the proxy's app registration docs)
- [x] One Organization per Keycloak Organization, linked by `partOf`, listing only the endpoints that organization may use
- [x] Bundle validated against the IG's constraints when built

Choosing a provider from the Brand Bundle ("Connect to my records") is left to the patient app. `useBranding` in `shared-ui` reads the bundle the server advertises.

## Task-based launch (SMART 2.1, experimental)

`POST /auth/launch/task` (`backend/src/routes/auth/oauth/task-launch.ts`, see [Task launch](./task-launch.md)) acts on a launch Task, given inline or as a reference that is read through the FHIR proxy with the caller's token, so scope, consent and tenant rules apply.

- [x] `task-ehr-launch` and `task-standalone-launch` validated against their profiles: `Task.code` from `smart-codes`, exactly one `smartonfhir-application` input, at most one `smartonfhir-appcontext` (`backend/src/lib/launch-task-profile.ts`)
- [x] EHR launch: a launch code minted from `Task.for` and `Task.encounter` under the same authorization as `POST /auth/launch` (`backend/src/routes/auth/oauth/launch-mint.ts`), answered with the app launch URL carrying `iss` and `launch`
- [x] Standalone launch: the app launch URL with `iss` only. A standalone launch has no launch parameter and so carries no context: an `appContext` input is refused with `400`, and `Task.for` and `Task.encounter` are listed in `context_not_carried`
- [x] EHR launch: the launch code is bound to the server's FHIR base, and an encounter is checked to belong to the patient
- [x] The application URL must be the launch URL of exactly one registered SMART app, from its `launch_url` or, for a dynamically registered app, one of its `launch_uris`, and the launch code is bound to that client
- [x] `appContext` returned as is in the token response, as for a CDS Hooks Link; `POST /auth/launch` accepts it too
- [x] Context references must point at the server the launch is for; `cancelled` and `entered-in-error` Tasks are refused with `409`
- [ ] Task `status` and `output` after launch: the specification defines none, so the Task is left unchanged

## App State (SMART 2.1, experimental)

The proxy hosts the App State endpoint itself at `{BASE_URL}/app-state`, apart from the upstream FHIR servers, which it may not be able to write to (`backend/src/lib/app-state/`, routes in `backend/src/routes/app-state.ts`, see [App State](./app-state.md)).

- [x] `POST /Basic`, `PUT` and `DELETE /Basic/[id]`, `GET /Basic?code=&subject=`, and `subject:missing=true` for global state; a CapabilityStatement at `/app-state/metadata` instantiating `smart-app-state-server`
- [x] Search values percent-decoded only, so a literal `+` in a code is a plus; one code per search; an empty searchset carries no `entry`
- [x] `smart-app-state-basic` rules: exactly one Coding, no `id` or `meta.versionId` on create, an absolute subject of a permitted type on a FHIR server the proxy serves, top-level `valueString` extensions only, and a 256 KB body unless raised with `APP_STATE_MAX_RESOURCE_BYTES`
- [x] `ETag` on every response; `If-Match` required on update and delete, `400` when it is missing (FHIR R4 http) and `412` for a stale version or a changed code or subject
- [x] Every request about a deleted id is a failed precondition (`412`), checked before the body or `If-Match`
- [x] Per-app, per-code permissions in the spec's six sets (query or modify, for the in-context patient, the in-context user, or global state) through `appStatePermissions` on SMART apps; `appStateCodes` and `appStateGlobalCodes` keep their meaning as shorthands
- [x] The subject bound to the in-context patient or user on the FHIR server the token's context belongs to (its `aud`, an absolute `fhirUser`, or the only server); refused in a multi-server deployment when that server cannot be determined
- [x] `patient/Basic.*` or `user/Basic.*` scopes, including `?code=` narrowing
- [x] The per-(code, subject) limit holds under concurrent creates (one transaction behind an advisory lock in PostgreSQL)
- [x] Stored in PostgreSQL (`smart_app_state`) when a database is configured, else in `DATA_DIR/app-state.json`; a database outage fails the request rather than splitting state across two stores
- [ ] State codes for apps registered by metadata document (CIMD), which have no Keycloak record to hold them

## Operational notes

These are not SMART requirements, but they decide how far the boxes above hold in a deployment.

- Rate limiting on the credential endpoints (`/auth/token`, `/auth/device`, `/auth/introspect`, `/auth/revoke`, `/auth/register`) is off unless `AUTH_RATE_LIMIT_PER_MINUTE` is set. It runs per route before body validation, and keys on the client address taken `TRUSTED_PROXY_HOPS` entries from the right of `X-Forwarded-For`, or on `CloudFront-Viewer-Address` for requests carrying the `CLOUDFRONT_ORIGIN_SECRET` origin header (`backend/src/lib/client-ip.ts`), so a client cannot pick its own bucket. The audit and OAuth event logs record the same address, and with a database the audit and event logs are shared by every node (`event_journal`).
- The `jti` replay cache and the launch-context store are shared through PostgreSQL when a database is configured; the `jti` is spent with a single `INSERT ... ON CONFLICT` and kept until the assertion's `exp` plus the 30-second clock skew. Launch codes are spent in the same table until they expire. So is the list of access tokens revoked through `/auth/revoke`, which every node checks in memory and refreshes from the database every five seconds. Without a database all three are per-process. The rate limiter counts per process in either case.
- Backend tests run in-process against mocked Keycloak and FHIR upstreams; the Postgres stores above are also tested against a real Postgres in CI (`backend/test/shared-state-postgres.test.ts`). The Inferno runs above and the [adversarial suite](compliance-reports#adversarial-multi-node-suite) run against a live Keycloak and HAPI FHIR server.
