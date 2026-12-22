# Environment Variables

Every environment variable the Proxy Smart backend reads. The tables are generated from [`proxy-smart.guido.json`](../proxy-smart.guido.json), which also carries each variable's valid range and the rules between them; edit the template and run `bun run config:generate`. `bun run check:config` runs the checks listed in [`guido.contract.json`](../guido.contract.json): the backend reads exactly the declared variables, these tables and `.env.example` are current, and `.env.example` and every compose file validate against the template.

## Core

<!-- guido:fields #core -->
| Variable | Description | Default |
|---|---|---|
| `BASE_URL` | Public base URL of this Proxy Smart instance, used for the issuer, discovery documents, FHIR proxy and MCP URLs and token audiences. Set it to the externally reachable origin in every non-local deployment; trailing slashes are removed. | `http://localhost:8445` |
| `CORS_ORIGINS` | Comma-separated browser origins allowed to call the backend, matched exactly. In production only these origins plus the webOrigins of SMART apps registered in Keycloak are allowed. When unset: Outside production: localhost:5173-5176, 3000, 4567, 8445 and BASE_URL. With NODE_ENV=production: none. Registered SMART app webOrigins from Keycloak are always merged in. | -- |
| `LOG_LEVEL` | Base log verbosity, case-insensitive. An unrecognised value falls back to the NODE_ENV default; the server, keycloak, fhir and auth categories always log at least info. When unset: info when NODE_ENV=production, otherwise debug. | -- |
| `NODE_ENV` | Runtime mode. production binds 0.0.0.0, logs JSON at info level, drops the localhost CORS defaults and enables the startup guards against dev bypass flags and the fixture admin secret; development allows internal-network URLs for client JWKS, dynamic registration and FHIR server registration. When unset: Unset when run from source (treated as non-production); the published Docker image sets production. | -- |
| `PORT` | TCP port the backend HTTP server listens on. It is also used to derive the proxy signing JWKS URL when PROXY_SIGNING_JWKS_URL is unset. | `8445` |
| `PROXY_SMART_EXTENSIONS` | Comma-separated absolute paths of extension modules the backend loads at startup, before it serves. Each module default-exports a Proxy Smart extension (@proxy-smart/extension-api). A module that fails to load stops the start. When unset: no extensions; the standard image ships none. | -- |
| `SITE_URL` | Public website origin used for canonical links on the landing and App Store pages, the post-login fallback redirect and client home URL resolution. Set it when the site and the API live on different hosts. When unset: Falls back to BASE_URL; trailing slashes are stripped. | -- |
| `ADMIN_UI_URL` | Where /webapp sends browsers when this deployment serves its admin UI from somewhere other than the image, such as a CDN path; the query string is kept. Set it only once that location serves the admin UI itself: a URL that routes back to this backend's /webapp redirects in a loop. When unset: the admin UI bundled in the image is served. | -- |
| `DEPLOYMENT_STAGE` | What this deployment is for. beta marks a public test server: the server-rendered pages and the docs show a banner saying it is a test environment where no real patient data or other sensitive information may be entered, and the admin UI and patient picker index pages carry &lt;meta name="deployment-stage" content="beta"&gt; so a client can show the same notice. An unrecognised value counts as production. Leave it unset on production and self-hosted deployments. | `production` |
<!-- /guido:fields -->

## Keycloak

<!-- guido:fields #keycloak -->
| Variable | Description | Default |
|---|---|---|
| `KEYCLOAK_ADMIN_CLIENT_ID` | Client id of the confidential Keycloak service account the backend uses for the Keycloak admin REST API, token introspection and dynamic client registration. Set it to the service-account client in your realm, usually admin-service. When unset: Unset is treated as unconfigured by the admin API factory, token introspection, CORS origin discovery, the event loggers and backend-services token calls. Only the service-account helper used by dynamic client registration and the DCR reaper, and the consent notification route, fall back to 'admin-service'. | -- |
| `KEYCLOAK_ADMIN_CLIENT_ROLES` | Comma-separated roles on the admin UI client that grant full admin access to this deployment. Set it to narrow or rename the admin roles; an empty value falls back to the defaults. | `proxy-smart-admin,admin,manage-users,manage-clients,manage-realm` |
| `KEYCLOAK_ADMIN_CLIENT_SECRET` | Client secret of the Keycloak service account named by KEYCLOAK_ADMIN_CLIENT_ID. In production the backend refuses to start when this equals the dev fixture secret from keycloak/realm-export.json. | *secret* |
| `KEYCLOAK_ADMIN_REALM_ROLES` | Comma-separated realm roles that grant full admin access to this deployment. Narrow it to proxy-smart-admin on a realm shared with other products; an empty value falls back to the defaults. | `proxy-smart-admin,admin,realm-admin,manage-users,manage-realm,realm-management` |
| `KEYCLOAK_ADMIN_UI_CLIENT_ID` | Client id of the public Keycloak client the admin web app signs in with. Admin user tokens must carry this client in aud or azp, and its client roles grant admin access, so change it only if your realm names that client differently. | `admin-ui` |
| `KEYCLOAK_AUDITOR_ROLES` | Comma-separated realm or admin UI client roles that grant read-only access to the admin API, for monitoring or CI principals such as drift checks. An empty value falls back to the default. | `proxy-smart-auditor` |
| `KEYCLOAK_BASE_URL` | URL the backend uses to reach Keycloak, typically the internal container address including any /auth prefix. Keycloak counts as configured only when this and KEYCLOAK_REALM are both set. | -- |
| `KEYCLOAK_DOMAIN` | Hostname that replaces the host of KEYCLOAK_BASE_URL to build the browser-facing Keycloak URL, keeping protocol, port and path. Prefer KEYCLOAK_PUBLIC_URL when the public URL also differs in scheme or port. | -- |
| `KEYCLOAK_PUBLIC_URL` | Browser-facing Keycloak URL used for authorize and login redirects, discovery documents and the expected token issuer (&lt;url&gt;/realms/&lt;realm&gt;). Set it whenever browsers reach Keycloak at a different address than the backend does. When unset: Derived from KEYCLOAK_BASE_URL, with its hostname replaced by KEYCLOAK_DOMAIN when that is set. | -- |
| `KEYCLOAK_REALM` | Name of the Keycloak realm that holds the SMART clients, users and scopes. Required together with KEYCLOAK_BASE_URL for authentication and the admin API to work. When unset: No default in config.ts; the system status page alone displays 'smart-on-fhir' when unset. | -- |
| `KEYCLOAK_REQUEST_TIMEOUT_MS` | Longest wait in milliseconds for any single call the backend makes to Keycloak: token, introspection, revocation, device and logout requests, discovery, the Admin API and service-account tokens. A call that times out or cannot connect makes the OAuth endpoints answer 503 temporarily_unavailable with Retry-After, and admin endpoints 503. | `10000` |
| `KEYCLOAK_ADMIN_BULK_TIMEOUT_MS` | Longest wait in milliseconds for Admin API operations that walk a whole user directory: syncing, removing imported users from and unlinking an LDAP user federation provider. Every other Keycloak call keeps KEYCLOAK_REQUEST_TIMEOUT_MS. | `600000` |
| `KEYCLOAK_JWKS_MAX_STALE_MS` | How old, in milliseconds, the realm signing keys last fetched from Keycloak may be while Keycloak cannot be reached. Within this window tokens keep verifying against those keys; past it, requests that need a token are answered 503 with Retry-After instead of 401. | `3600000` |
| `CLIENT_CONFIG_MAX_STALE_MS` | How long in milliseconds the last client registration read from Keycloak (redirect URIs, server access, user restrictions, App State codes) keeps being used while Keycloak cannot be asked. Past it, requests that need the registration fail as unavailable. A fresh read is cached for 5 minutes either way. | `3600000` |
| `UPSTREAM_ACR_VALUES` | Comma-separated acr values an upstream identity provider may report, advertised in the realm's acr_values_supported. Keycloak forwards an app's acr_values to the brokered provider, and the acr that provider reports reaches the app's tokens as the upstream_acr claim; an app with a required ACR only gets tokens whose upstream_acr matches. Each value maps to a level of authentication no local flow reaches, so Keycloak's own acr claim never asserts it. When unset: none is advertised, and the upstream_acr claim is still emitted. | -- |
| `USER_PROFILE_ATTRIBUTES` | Comma-separated names of extra user attributes to declare in the realm's user profile at startup, viewable by the user and editable by admins. Keycloak drops attributes its user profile does not declare, so list every attribute an identity provider mapper imports beyond the ones the proxy declares itself (fhirUser, organization and its context attributes). Attributes are only ever added; removing a name here leaves the realm as it is. When unset: only the proxy's own attributes are declared. | -- |
| `IDP_CONNECTION_TEST_TIMEOUT_MS` | Timeout in milliseconds for each URL the admin identity provider connection test calls (discovery document, SAML metadata or endpoints). Zero or a non-numeric value falls back to the default. | `5000` |
<!-- /guido:fields -->

## Database and multi-node state

<!-- guido:fields #database-and-multi-node-state -->
| Variable | Description | Default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string for admin configuration and state every backend node must share (token launch context, spent client assertions and launch codes, revoked access tokens, Consent changes, App State, SMART Health Link sessions, the admin audit log and monitoring events). Unset falls back to the PG* variables, and without either the backend keeps state in files under DATA_DIR and in process memory, which only suits a single node. | *secret* |
| `ADMIN_AUDIT_RETENTION_DAYS` | Days the shared database keeps admin audit events (every admin change and its actor). Applies only with DATABASE_URL or the PG* variables; without a database the audit log is a file under logs/admin-audit on the node. | `365` |
| `MONITORING_EVENT_RETENTION_DAYS` | Days the shared database keeps OAuth, consent, FHIR proxy, sign-in and email monitoring events, so every node's dashboard and export show the same history. Applies only with DATABASE_URL or the PG* variables. | `7` |
| `DATA_DIR` | Directory for file-backed persistence such as configuration files, SMART Health Link sessions when no database is configured, and the documentation search cache. Missing config files are seeded into it from the image on startup; mount a volume here so data survives redeploys. When unset: &lt;working directory&gt;/data, which is /app/backend/data in the Docker image. | -- |
| `PGDATABASE` | Name of the application database when the connection is given as discrete PG* parts. The backend creates this database at startup if it does not exist yet. Set by the platform or build, not by an operator. | -- |
| `PGHOST` | PostgreSQL host when the connection is given as discrete PG* parts instead of DATABASE_URL, for example when a platform injects the password as a separate secret. Set by the platform or build, not by an operator. | -- |
| `PGMAINTENANCEDB` | Existing database the backend connects to at startup to create PGDATABASE when it is missing. Change it only if the server has no postgres database or the user cannot connect to it. Set by the platform or build, not by an operator. | `postgres` |
| `PGPASSWORD` | PostgreSQL password when the connection is given as discrete PG* parts. Keeps the password out of a single connection-string variable. Set by the platform or build, not by an operator. | *secret* |
| `PGPORT` | PostgreSQL port when the connection is given as discrete PG* parts. Set by the platform or build, not by an operator. | `5432` |
| `PGSSLMODE` | Set to no-verify to encrypt the Postgres connection without verifying the server certificate, for a server with a self-signed certificate. Any other value is ignored; prefer PGSSLROOTCERT for verified TLS. | -- |
| `PGSSLROOTCERT` | Path to a CA bundle; when set, the Postgres connection uses TLS and verifies the server certificate against it. Required for managed Postgres that forces TLS (the Docker image ships the Amazon RDS bundle at /etc/ssl/certs/rds-global-bundle.pem); an unreadable path fails startup. | -- |
| `PGUSER` | PostgreSQL user when the connection is given as discrete PG* parts. Needs permission to create PGDATABASE if it does not exist yet. Set by the platform or build, not by an operator. | -- |
| `PG_CONNECT_TIMEOUT_MS` | Longest wait in milliseconds for a new PostgreSQL connection or for a free slot in the pool of 10. A store whose call fails this way answers from the node's memory until the database is reachable again. | `3000` |
| `PG_STATEMENT_TIMEOUT_MS` | Longest a PostgreSQL statement on the request path may run, in milliseconds; PostgreSQL cancels it (statement_timeout) and the client gives up one second later on a connection that no longer answers. Schema setup at startup uses PG_SCHEMA_TIMEOUT_MS instead. | `5000` |
| `PG_SCHEMA_TIMEOUT_MS` | Longest a store's schema setup may run, in milliseconds: waiting for another node's schema lock, creating tables and building indexes on existing data. Also bounds creating the application database at startup. | `120000` |
| `PG_OUTAGE_COOLDOWN_MS` | After a shared PostgreSQL store fails, how long in milliseconds it answers from this node's memory without calling the database, before exactly one call probes it again. Requests then skip the connect and statement deadlines while the database is down. 0 probes on every call. | `5000` |
<!-- /guido:fields -->

With a database configured, the backend creates and uses these tables in addition to the admin
configuration:

- `smart_token_context`: the launch context of each issued token by `jti`, so token introspection
  and the FHIR proxy return the same `patient`, `encounter`, `fhirContext` and actor chain on every
  node, not only on the node that issued the token
- `client_assertion_jti`: spent `private_key_jwt` assertion ids (a SHA-256 digest of client id and
  `jti`), so an assertion replayed to another node is refused
- `smart_launch_session`: the SMART authorization session between `/authorize`, the identity
  provider's callback, the pickers and the token exchange, so each of those requests may reach any
  node; sessions expire after 10 minutes

Rows carry an expiry and are purged every minute. Each node also keeps what it wrote or read in
memory, and keeps serving from memory if the database becomes unreachable. Without a database these
stores are per-process, and a deployment with more than one backend node then needs sticky routing
for sign-in and introspection and loses cross-node replay protection.

## Client addresses and rate limiting

<!-- guido:fields #client-addresses-and-rate-limiting -->
| Variable | Description | Default |
|---|---|---|
| `AUTH_RATE_LIMIT_PER_MINUTE` | Requests per minute per client address on each OAuth credential endpoint (token, device, introspect, revoke, register); excess requests get 429 with Retry-After. 0 turns the limiter off, and the count is kept per backend node. | `0` |
| `TRUSTED_PROXY_HOPS` | Number of reverse proxies in front of the backend that append to X-Forwarded-For; the client address is taken that many entries from the right. 0 ignores the header and uses the socket peer, so set it to the exact depth of your proxy chain. | `0` |
| `CLOUDFRONT_ORIGIN_SECRET` | Secret a CloudFront distribution in front of the backend sends in the X-Origin-Verify origin header. A request carrying it is attributed to the address in CloudFront-Viewer-Address; any other request falls back to TRUSTED_PROXY_HOPS, so a client cannot choose its own address. When unset: CloudFront-Viewer-Address is ignored. | *secret* |
<!-- /guido:fields -->

Set `TRUSTED_PROXY_HOPS` to the exact depth of your proxy chain. Too low and every client shares
the address of your outermost proxy; too high and a client can pick its own address by sending an
`X-Forwarded-For` header. The same address is recorded in the audit and OAuth event logs.

The limiter counts per backend node. Resource servers that introspect every request from one
address, and test harnesses that request many tokens, need a limit with headroom for that volume.

## FHIR

<!-- guido:fields #fhir -->
| Variable | Description | Default |
|---|---|---|
| `FHIR_BUNDLE_MAX_ENTRIES` | Maximum number of entries accepted in a batch or transaction Bundle; each entry is authorized separately. Zero or invalid values fall back to 100. | `100` |
| `FHIR_PAGING_CURSOR_TTL_MS` | How long a search page link stays usable, in milliseconds. Pages are served only to the client and user that ran the search. Zero or invalid values fall back to one hour. | `3600000` |
| `FHIR_UNKNOWN_SERVER_RETRY_MS` | While an upstream FHIR server has not answered its /metadata, a request for a server name the proxy does not know re-reads that metadata at most this often, in milliseconds. 0 retries on every such request. | `10000` |
| `FHIR_UPSTREAM_TIMEOUT_MS` | Longest wait in milliseconds for an answer from an upstream FHIR server; the proxy then answers 504 with an OperationOutcome. Keep it below the idle timeout of the load balancer in front of the proxy (60 s on AWS). DICOMweb requests keep DICOMWEB_TIMEOUT_MS. | `55000` |
| `UPSTREAM_CIRCUIT_FAILURES` | Consecutive timeouts or connection failures after which an upstream FHIR or DICOMweb server (by origin) is refused without a request: the proxy answers 503 with Retry-After at once, and the system status reports the server as degraded. Any answer from the server, error statuses included, resets the count. | `5` |
| `UPSTREAM_CIRCUIT_COOLDOWN_MS` | How long in milliseconds an upstream server refused after UPSTREAM_CIRCUIT_FAILURES failures stays refused before exactly one request probes it again; also the Retry-After sent with a 504 upstream timeout. | `30000` |
| `FHIR_SLOW_RESPONSE_MS` | A FHIR server answer slower than this, in milliseconds, counts as slow: the health check calls the server degraded, and monitoring counts slow requests. | `1000` |
| `FHIR_ERASE_UNSIGNED_OWN_RECORDS` | Lets a patient erase, with $erase, a record that no added-by Provenance from this proxy covers, when the version it was created as is on their own chart, names no other author, and no clinician attested it. Off, only records the proxy signed as theirs can be erased. Accepts true or false; any other value stops the backend from starting. | `false` |
| `FHIR_SERVER_BASE` | Comma-separated base URLs of the upstream FHIR servers the proxy fronts. Upstream bases are also accepted as token audiences. When unset or empty: the proxy starts with no FHIR server, reports FHIR as not configured, and serves the servers an admin registers through the admin API. | -- |
| `FHIR_SUPPORTED_VERSIONS` | Comma-separated FHIR versions the proxy accepts; the first entry is the fallback when a server does not report its version. Add R5 only when upstream servers serve it. | `R4` |
<!-- /guido:fields -->

## SMART Configuration

<!-- guido:fields #smart-configuration -->
| Variable | Description | Default |
|---|---|---|
| `APP_STATE_MAX_PER_SUBJECT` | Maximum number of SMART App State resources kept per state code and subject. Zero, negative or non-numeric values fall back to 20. | `20` |
| `APP_STATE_MAX_RESOURCE_BYTES` | Largest SMART App State resource accepted, in bytes. The SMART spec requires accepting at least 256KB, so smaller or invalid values are raised to 262144. | `262144` |
| `BACKEND_SERVICE_TOKEN_LIFESPAN` | Access token lifetime in seconds applied to clients that get a service account (SMART Backend Services) when the create or update request names none. SMART Backend Services says it SHOULD NOT exceed 300; zero or invalid values fall back to 300. | `300` |
| `CLIENT_ASSERTION_ALGORITHMS` | Comma-separated JWS algorithms accepted on private_key_jwt client assertions and advertised as token_endpoint_auth_signing_alg_values_supported. Only asymmetric algorithms (RS256/384/512, PS256/384/512, ES256/384/512) can ever be accepted. | `RS384,ES384` |
| `JWKS_CACHE_MAX_TTL_MS` | Upper bound in milliseconds on how long a client JWKS fetched from its URL is cached, regardless of the Cache-Control max-age it sends. Zero or invalid values fall back to 3600000. | `3600000` |
| `JWKS_CACHE_TTL_MS` | How long in milliseconds a client JWKS is cached when its response carries no Cache-Control header. A Cache-Control header always wins, capped by JWKS_CACHE_MAX_TTL_MS. | `60000` |
| `JWKS_FETCH_TIMEOUT_MS` | Timeout in milliseconds for fetching a client's JWKS from its jwks_uri during private_key_jwt authentication. Zero or a non-numeric value falls back to the default. | `5000` |
| `JWKS_REFETCH_MIN_INTERVAL_MS` | Minimum gap in milliseconds between forced reloads of one client's JWKS after an assertion names an unknown kid. Limits how often a client can make the proxy refetch its keys. | `30000` |
| `SMART_CAPABILITIES` | Comma-separated list that replaces the capabilities advertised in .well-known/smart-configuration. Leave unset to advertise the built-in list. | `launch-ehr,launch-standalone,authorize-post,client-public,client-confidential-symmetric,client-confidential-asymmetric,sso-openid-connect,context-standalone-patient,context-standalone-encounter,context-ehr-patient,context-ehr-encounter,context-banner,context-style,permission-offline,permission-online,permission-patient,permission-user,permission-v2,permission-v1,smart-app-state` |
| `SMART_CONFIG_CACHE_TTL` | How long in milliseconds the generated SMART configuration, built from Keycloak's discovery document, is cached before it is rebuilt. | `300000` |
| `SMART_INTROSPECTION_SCOPE` | Scope a SMART bearer token must carry to call /auth/introspect. The backend creates it as a Keycloak client scope at startup. | `token-introspection` |
| `SMART_LAUNCH_CODE_TTL` | Lifetime in seconds of the signed EHR launch codes the proxy mints. Keep it short, since a launch code only needs to survive the redirect to the app. | `300` |
| `SMART_LAUNCH_SECRET` | Secret that signs EHR launch codes, which any backend node may redeem. Leave it unset when PROXY_SIGNING_KEY_FILE or PROXY_SIGNING_KEY_PEM is set: it is then derived from that key, so every node agrees. Without either, each process generates its own and only a single node works. | *secret* |
| `SMART_SCOPES_SUPPORTED` | Comma-separated list that replaces the built-in preferred SMART scopes. These scopes are created in Keycloak at startup and advertised first, followed by the other requestable scopes Keycloak reports. | `openid,profile,fhirUser,launch,launch/patient,launch/encounter,online_access,offline_access,patient/*.cruds,patient/*.rs,user/*.cruds,user/*.rs,system/*.cruds,system/*.rs,patient/*.read,patient/*.write,patient/*.*,user/*.read,user/*.write,user/*.*,system/*.read,system/*.write,system/*.*` |
<!-- /guido:fields -->

## Access Control

<!-- guido:fields #access-control -->
| Variable | Description | Default |
|---|---|---|
| `ALLOWED_EXTERNAL_AUDIENCES` | Comma-separated list of external resource servers that may be named as aud or resource in authorize requests, for services that use this proxy as their authorization server. An entry starting with a dot (e.g. .example.com) matches that domain and all its subdomains at authorize time; other entries match as URL prefixes. When unset: Unset means an empty list: only this proxy's own FHIR, MCP and resource endpoints are accepted as aud/resource. | -- |
| `FHIR_AUDIENCE_ENFORCEMENT` | Whether a FHIR request's access token must carry this FHIR server (or its resource client) in aud. Use audit-only to log mismatches before switching to enforce; any other value stops the backend from starting. The default is the access posture in backend/src/lib/access-posture.json. | `enforce` |
| `JWT_AUDIENCE_ENFORCEMENT` | Whether access tokens on the admin API, MCP endpoint and other proxy call sites must carry an accepted aud or azp. Set to disabled only temporarily while debugging or migrating clients; any other value keeps enforcement on. | `enforce` |
| `JWT_EXPECTED_AUDIENCE` | Legacy override that replaces the built-in set of accepted token audiences with this single value at every call site that does not name its own audience. A URL value is matched as a prefix, anything else must equal aud or azp exactly; leave it unset unless you know you need it, because it can lock out admin UI logins. When unset: Unset uses the built-in audience set: the admin-ui and admin-service client ids, the MCP endpoint URL, the proxy FHIR base, the upstream FHIR server bases and configured external audiences. | -- |
| `ROLE_BASED_FILTERING_MODE` | Role-based data isolation driven by the token's fhirUser claim, for example limiting a practitioner to their own patients. audit-only logs what would be filtered without filtering. Any other value stops the backend from starting. The default is the access posture in backend/src/lib/access-posture.json. | `enforce` |
| `SCOPE_ENFORCEMENT_MODE` | Whether the FHIR proxy checks the token's SMART scopes against the requested resource type and interaction. audit-only logs violations without blocking. Any other value stops the backend from starting. The default is the access posture in backend/src/lib/access-posture.json. | `enforce` |
| `TENANT_ISOLATION_MODE` | Whether a user's Keycloak organization must be one a FHIR server is assigned to before requests reach that server. enforce answers 403 when it is not, audit-only logs and allows; servers with no organizations assigned stay open to everyone. Any other value stops the backend from starting. The default is the access posture in backend/src/lib/access-posture.json. | `disabled` |
| `TENANT_QUERY_ISOLATION` | When true, FHIR search requests from a user with an organization get a _tag filter on the https://proxy-smart.com/tenant system, so tenants sharing one FHIR server only see their own resources. Resources must already be tagged with that organization on write. Accepts true or false; any other value stops the backend from starting. | `false` |
<!-- /guido:fields -->

## Consent Enforcement

<!-- guido:fields #consent-enforcement -->
| Variable | Description | Default |
|---|---|---|
| `CONSENT_APP_URL` | URL of the consent management app, returned as consentRequestUrl in the 403 response when a request is denied for missing consent. Set it so apps can send the patient somewhere to grant consent. A SMART app chosen as the consent app in the admin UI takes precedence, else a consent app the deployment serves under public/apps (smart-manifest.json category consent). | -- |
| `CONSENT_CACHE_TTL` | How long a consent decision is cached, in milliseconds. A Consent written through the proxy takes effect at once on the node that took it and within 5 seconds on the others; this bounds only changes made at the FHIR server directly. | `60000` |
| `CONSENT_ENABLED` | Turns consent checking on FHIR requests on or off. Accepts true or false; any other value stops the backend from starting. The default is the access posture in backend/src/lib/access-posture.json. | `true` |
| `CONSENT_EXEMPT_CLIENTS` | Comma-separated OAuth client IDs whose requests skip consent checks. Use it for trusted internal clients such as clinical systems that operate under treatment exceptions. | -- |
| `CONSENT_EXEMPT_RESOURCE_TYPES` | Comma-separated FHIR resource types that never require consent, in addition to CapabilityStatement and metadata. Resource types outside the patient compartment are skipped automatically. When unset: CapabilityStatement and metadata are always exempt; listed types are added to them. | -- |
| `CONSENT_MODE` | How consent decisions are applied: enforce denies requests without consent, audit-only logs what would be denied, disabled skips checks. Any other value stops the backend from starting. The default is the access posture in backend/src/lib/access-posture.json. | `enforce` |
| `CONSENT_REQUIRED_RESOURCE_TYPES` | Comma-separated FHIR resource types to restrict consent checks to. When set, only these types are checked and every other type skips consent; leave it empty to check all patient-compartment types. | -- |
| `CONSENT_PRIVACY_POLICY_URI` | The privacy policy patients consent under, written as Consent.policy.uri when the PCF mapper (POST /admin/consent/migrate-pcf) rewrites a grant or custody Consent that names no policy. The consent settings in the admin UI override it per realm. | `https://proxy-smart.com/fhir/policy/patient-privacy` |
| `CONSENT_SHARE_POLICY_URI` | The policy a patient shares under, written as Consent.policy.uri on the Consent that mirrors each SMART Health Link share. Point it at the deployment's sharing or privacy policy. The consent settings in the admin UI override it per realm. | `https://proxy-smart.com/fhir/policy/smart-health-link` |
<!-- /guido:fields -->

## Identity Assurance Level (IAL)

<!-- guido:fields #identity-assurance-level-ial -->
| Variable | Description | Default |
|---|---|---|
| `IAL_ALLOW_ON_PERSON_LOOKUP_FAILURE` | Allows access when the Person resource for the user cannot be fetched. Leave it false to fail closed. Accepts true or false; any other value stops the backend from starting. | `false` |
| `IAL_CACHE_TTL` | How long fetched Person resources are cached, in milliseconds. Lower it when identity assurance changes must apply faster. | `300000` |
| `PATIENT_ONBOARDING_URL` | Default page where a user links their account to a patient record, offered as error_uri when a launch is refused because the account has no fhirUser. The Identity Assurance settings in the admin UI override it at runtime with a SMART app or another URL, including switching the link off. When unset: Empty string; the refusal is explained without a link unless the admin UI sets one. | -- |
| `IAL_ENABLED` | Turns on identity assurance checks that verify the user's Person resource and its link to the patient before granting access. Accepts true or false; any other value stops the backend from starting. | `false` |
| `IAL_MINIMUM_LEVEL` | Minimum identity assurance level required for general patient data access. Any other value stops the backend from starting. | `level1` |
| `IAL_SENSITIVE_MINIMUM_LEVEL` | Minimum identity assurance level required for the resource types listed in IAL_SENSITIVE_RESOURCE_TYPES. Any other value stops the backend from starting. | `level3` |
| `IAL_SENSITIVE_RESOURCE_TYPES` | Comma-separated FHIR resource types that require the elevated IAL_SENSITIVE_MINIMUM_LEVEL. Use it for sensitive data such as prescriptions or diagnostic reports. | -- |
| `IAL_VERIFY_PATIENT_LINK` | Checks that the token's patient appears in the user's Person.link entries. Accepts true or false; any other value stops the backend from starting. | `true` |
<!-- /guido:fields -->

## DICOMweb Proxy

<!-- guido:fields #dicomweb-proxy -->
| Variable | Description | Default |
|---|---|---|
| `DICOMWEB_BASE_URL` | Base URL of an upstream PACS DICOMweb endpoint, used to create a default DICOM server when none is configured in the admin UI. Leave unset to manage DICOM servers only through the admin UI. | -- |
| `DICOMWEB_PASSWORD` | Password for Basic authentication against the upstream PACS. Set it together with DICOMWEB_USERNAME. | *secret* |
| `DICOMWEB_QIDO_ROOT` | QIDO-RS (search) root of the upstream PACS. Set it only when search is served from a different path than DICOMWEB_BASE_URL. When unset: Falls back to DICOMWEB_BASE_URL. | -- |
| `DICOMWEB_TIMEOUT_MS` | Timeout in milliseconds for requests to the upstream PACS. Raise it for slow archives or large studies. | `30000` |
| `DICOMWEB_UPSTREAM_AUTH` | Full Authorization header value sent to the upstream PACS, for example a Basic or Bearer credential. It takes precedence over DICOMWEB_USERNAME and DICOMWEB_PASSWORD. | *secret* |
| `DICOMWEB_USERNAME` | Username for Basic authentication against the upstream PACS. Set it together with DICOMWEB_PASSWORD. | -- |
| `DICOMWEB_WADO_ROOT` | WADO-RS (retrieve) root of the upstream PACS. Set it only when retrieval is served from a different path than DICOMWEB_BASE_URL. When unset: Falls back to DICOMWEB_BASE_URL. | -- |
| `DICOM_UPLOAD_ADMISSION_URL` | URL of an upload admission service that decides whether a STOW-RS upload may be stored. For each upload by a signed-in user, the proxy measures the PACS bytes of the studies that user added and POSTs subject, fhirUser, clientId, usedBytes, incomingBytes (null for a chunked upload), studyInstanceUid and dicomServerId; the service answers allow, and optionally limitBytes and reason. A refusal is answered 413, and a chunked upload is cut off at limitBytes. System-scoped tokens, callers without a fhirUser and PACS whose usage cannot be measured (only Orthanc can be today) are not checked. When unset: uploads are unlimited. | -- |
| `DICOM_UPLOAD_ADMISSION_SECRET` | Shared secret sent to DICOM_UPLOAD_ADMISSION_URL as a bearer token. A service host listed in UPSTREAM_MTLS_HOSTS also gets the proxy's client certificate. When unset: no Authorization header is sent. | *secret* |
| `DICOM_UPLOAD_ADMISSION_TIMEOUT_MS` | How long, in milliseconds, the proxy waits for the upload admission service before treating the call as failed. Zero or a non-numeric value falls back to the default. | `3000` |
| `DICOM_UPLOAD_ADMISSION_ON_ERROR` | What happens to an upload when the admission service times out, fails or gives an answer without a boolean allow: allow stores it and logs a warning, deny answers 503. Any other value stops the backend from starting. | `allow` |
| `DICOM_UPLOAD_ADMISSION_CLAIMS` | Comma-separated claims of the caller's verified token to forward to DICOM_UPLOAD_ADMISSION_URL as a claims object. A listed claim the token does not carry is left out. When unset: no claims are sent. | -- |
<!-- /guido:fields -->

## MCP

<!-- guido:fields #mcp -->
| Variable | Description | Default |
|---|---|---|
| `MCP_ENDPOINT_PATH` | Path under BASE_URL where the Streamable HTTP MCP endpoint is mounted; it is also the MCP resource indicator and an accepted token audience. Must start with a slash. | `/mcp` |
| `MCP_PREFAB_UI` | Default for rendering MCP tool results as prefab UIs for MCP Apps hosts such as VS Code or Claude Desktop; the Prefab UI toggle on the AI Tools page overrides it. When on, tools stop advertising an outputSchema; only the exact value true enables it. | `false` |
| `OPENAI_API_KEY` | OpenAI API key for documentation search embeddings. Set alone, it selects the openai embedding provider; with EMBEDDING_BASE_URL it is sent to that OpenAI-compatible server instead. | *secret* |
| `EMBEDDING_PROVIDER` | Embedding provider behind documentation search (the docs API and the search_documentation MCP tool). bedrock uses the task's AWS credentials and region, so no key is needed and queries stay in the AWS account; openai reaches OpenAI or any OpenAI-compatible server; none turns search off. When unset: openai if OPENAI_API_KEY is set, otherwise none. | -- |
| `EMBEDDING_MODEL` | Embedding model for documentation search. Changing the provider, endpoint or model re-embeds the documentation. When unset: text-embedding-3-small for openai, amazon.titan-embed-text-v2:0 for bedrock. | -- |
| `EMBEDDING_BASE_URL` | Base URL of an OpenAI-compatible embeddings server (Ollama, vLLM, LiteLLM, Azure OpenAI) for the openai provider. OPENAI_API_KEY is optional with it. | -- |
| `RAG_CHUNK_SIZE` | Target size in characters of each documentation chunk embedded for documentation search. Larger chunks give more context per hit and fewer embeddings. | `1200` |
| `RAG_DOCS_DIR` | Directory of markdown documentation that documentation search indexes. Set it only when the docs live somewhere the automatic lookup does not find. When unset: The first existing docs directory next to the backend: the repository docs/ in development, /app/docs in the Docker image. | -- |
| `RAG_EMBEDDING_BATCH_SIZE` | How many documentation chunks are sent to the embedding provider per request when building the search index. Lower it if requests hit rate or size limits. | `64` |
| `RAG_MIN_CHUNK_SIZE` | Smallest documentation chunk in characters kept on its own for documentation search; shorter fragments are merged with neighbours. | `200` |
<!-- /guido:fields -->

## App Store

<!-- guido:fields #app-store -->
| Variable | Description | Default |
|---|---|---|
| `APP_STORE_SHOW_ADMIN` | Shows an Admin link in the header of the public app store and instance pages. Only the exact value true enables it; leave it off on public deployments because the console is for staff admins only. | `false` |
<!-- /guido:fields -->

Replaces `APP_STORE_HIDE_ADMIN`, which defaulted to SHOWING the link: a deployment that set
nothing published a link to the staff console on a public page. Set `APP_STORE_SHOW_ADMIN=true`
to get the old behaviour back on an internal deployment.

## Branding (SMART 2.2.0 User-Access Brands)

<!-- guido:fields #branding-smart-220-user-access-brands -->
| Variable | Description | Default |
|---|---|---|
| `BRAND_ACCENT_COLOR` | Accent colour used to theme the login and other auth pages, as a CSS hex, rgb()/hsl() or keyword colour. Values that are not a safe CSS colour are ignored; it is never published in branding.json. When unset: Unset falls back to BRAND_PRIMARY_COLOR wherever an accent is rendered. | -- |
| `BRAND_ADDITIONAL_PORTALS` | JSON array of further patient portals, each published as its own organization-portal extension in the brand bundle. Each item needs name and an http(s) url and may carry description, logoUrl, logoLicenseUrl and serverIds; an invalid array is ignored with a warning. | -- |
| `BRAND_ADDRESS_CITY` | City of the organization address published in the user-access brand bundle. | -- |
| `BRAND_ADDRESS_COUNTRY` | Country of the organization address published in the user-access brand bundle. | -- |
| `BRAND_ADDRESS_LINE` | Street address of the organization published in the brand bundle. Separate multiple address lines with a newline. | -- |
| `BRAND_ADDRESS_POSTAL_CODE` | Postal code of the organization address published in the brand bundle. | -- |
| `BRAND_ADDRESS_STATE` | State or province of the organization address published in the brand bundle. | -- |
| `BRAND_ALIASES` | Comma-separated alternative names of the organization, published as Organization.alias in the brand bundle so apps can find it by former or informal names. When unset: Unset means no aliases. | -- |
| `BRAND_APP_STORE_URL` | URL of an external app store. When set, /apps redirects there instead of serving the built-in store, and the SMART configuration advertises it as app_store_url. | -- |
| `BRAND_CATEGORY` | SMART user-access category of the organization, published as its Organization.type in the brand bundle. Values outside the SMART UserAccessCategory value set fall back to prov. | `prov` |
| `BRAND_DEVELOPER_URL` | HTTPS URL where app developers learn how to get access, published as each Endpoint's contact in the brand bundle. The admin API requires https; the env value is not validated. When unset: Unset uses BASE_URL + /docs/admin-ui/smart-apps. | -- |
| `BRAND_IDENTIFIER` | Identifier value of the brand, advertised as user_access_brand_identifier in the SMART configuration and as the Organization identifier. Usually the organization website URL. When unset: Unset uses BRAND_WEBSITE, then BASE_URL, then http://localhost:8445. | -- |
| `BRAND_IDENTIFIER_SYSTEM` | Identifier system for BRAND_IDENTIFIER. Keep the default when the identifier is a URL; set it to another system (for example an NPI system URI) when using a registry identifier. | `urn:ietf:rfc:3986` |
| `BRAND_LOGIN_THEME` | Keycloak login theme name reported in the brand configuration. It is not applied to Keycloak by itself: the realm's own loginTheme overrides it once loaded, startup sets the realm to the shipped theme, and only saving Branding in the admin UI writes a theme to the realm. | -- |
| `BRAND_LOGO_LICENSE_URL` | URL of the license terms for the brand logo, published as brandLogoLicense in the brand bundle. | -- |
| `BRAND_LOGO_URL` | URL of the organization logo (SVG or 1024px PNG with transparent background), published as brandLogo in the brand bundle. | -- |
| `BRAND_NAME` | Display name of the organization, used as Organization.name in the brand bundle and on the instance pages. Saving it in the admin UI also sets the Keycloak login page heading. | `Proxy Smart Backend` |
| `BRAND_PORTAL_DESCRIPTION` | Markdown description of the primary patient portal, published in the organization-portal extension. When unset: When BRAND_PORTAL_NAME and BRAND_PORTAL_URL are both unset and the patient-portal app is deployed, its manifest description is used. | -- |
| `BRAND_PORTAL_LOGO_LICENSE_URL` | URL of the license terms for the patient portal logo, published as portalLogoLicense. | -- |
| `BRAND_PORTAL_LOGO_URL` | URL of the primary patient portal logo, published as portalLogo in the brand bundle. | -- |
| `BRAND_PORTAL_NAME` | Name patients know the primary patient portal by, published in the organization-portal extension of the brand bundle. When unset: When this and BRAND_PORTAL_URL are both unset and the patient-portal app is deployed, its manifest client_name (or Patient Portal) is used. | -- |
| `BRAND_PORTAL_URL` | Patient portal URL advertised in the User-Access Brand bundle. It is also where SMART Health Link recipients land when the minting app has no usable launch URL. When unset: When both BRAND_PORTAL_NAME and BRAND_PORTAL_URL are unset and the patient-portal app is deployed, the portal is auto-detected as {BASE_URL}/apps/patient-portal/. SMART Health Link viewers fall back to the same path. | -- |
| `BRAND_PRIMARY_COLOR` | Primary brand colour used on the themed login and landing pages. Accepts a hex colour (#rgb, #rrggbb, #rrggbbaa), a flat rgb()/hsl() function or a CSS colour keyword; anything else is silently ignored. | -- |
| `BRAND_WEBSITE` | Organization website advertised in the User-Access Brand bundle. It also serves as the default brand identifier when BRAND_IDENTIFIER is unset. When unset: Falls back to BASE_URL, then http://localhost:8445. | -- |
<!-- /guido:fields -->

## SMART Health Links

<!-- guido:fields #smart-health-links -->
| Variable | Description | Default |
|---|---|---|
| `SHL_DB_PATH` | Path of the SQLite file that stores SMART Health Link sessions when no database is configured. With DATABASE_URL or the PG* variables, sessions live in Postgres instead, and active sessions found in this file are moved there once on startup. When unset: DATA_DIR/shl-sessions.sqlite. | -- |
| `SHL_EXCHANGE_CLIENT_ID` | Client id of the confidential Keycloak service account the SMART Health Links flow uses for RFC 8693 token exchange. The backend creates or reconciles this client in Keycloak at startup. | `shl-exchange` |
| `SHL_EXCHANGE_CLIENT_SECRET` | Secret of the SHL token-exchange client; the backend sets Keycloak's copy to match it at startup. Without it SMART Health Links are disabled. | *secret* |
| `URL_SHORTENER_BASE` | Base URL of your own shortener service that creates short SMART Health Link URLs via POST &lt;base&gt;/api/shorten when a share request opts in with shortenUrl. The viewer URL, which carries the link's key, is sent to it. When unset: nothing is shortened and no share is sent to a shortener. | -- |
| `URL_SHORTENER_ENABLED` | Whether SMART Health Link shares that ask for a short URL may use the shortener at URL_SHORTENER_BASE. Only the exact value false disables it; with URL_SHORTENER_BASE unset, when disabled, or on failure the share carries no short URL. | `true` |
<!-- /guido:fields -->

## Signing keys

<!-- guido:fields #signing-keys -->
| Variable | Description | Default |
|---|---|---|
| `PROXY_SIGNING_JWKS_URL` | URL from which Keycloak fetches this backend's JWKS to verify proxy-signed client assertions. Set it whenever Keycloak cannot reach the backend as 'backend' on the compose network, for example on ECS, or every private_key_jwt client fails with invalid_client. When unset: Derived as http://localhost:&lt;PORT&gt;/.well-known/jwks.json when the Keycloak host is loopback, otherwise http://backend:&lt;PORT&gt;/.well-known/jwks.json (the docker-compose service name). | -- |
| `PROXY_SIGNING_KEY_FILE` | Path to a PEM RSA private key the proxy uses to sign federated client assertions it forwards to Keycloak, published at /.well-known/jwks.json. Without a key each node generates a throwaway one at startup, so set it for persistence and for any deployment with more than one backend node. | -- |
| `PROXY_SIGNING_KEY_ID` | Key id (kid) published for the proxy signing key and put in the header of every proxy-signed assertion. Change it when you rotate the key so Keycloak picks up the new one. | `proxy-signing-key-1` |
| `PROXY_SIGNING_KEY_PEM` | The proxy signing RSA private key as inline PEM, for platforms that inject secrets as environment variables. Use PROXY_SIGNING_KEY_FILE instead when you can mount a file. | *secret* |
<!-- /guido:fields -->

## Tracing

OpenTelemetry tracing is off until an OTLP endpoint is set. Each request then gets a server span named by its route template, with client spans for the calls it makes to FHIR and DICOMweb servers, Keycloak and PostgreSQL; outbound HTTP calls carry a W3C `traceparent`, and log lines written during a traced request carry its `traceId`. Spans hold methods, route templates, status codes, dependency hosts, FHIR resource types and SQL verbs and table names, never tokens, headers, query strings, resource ids, SQL text or bodies.

<!-- guido:fields #tracing -->
| Variable | Description | Default |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL of an OpenTelemetry collector that accepts OTLP over HTTP. Set, the backend traces requests and exports the spans as OTLP/HTTP JSON to its /v1/traces path; unset, no tracing runs, nothing is exported and no traceparent header is added. The exporter also honours the standard OTEL_EXPORTER_OTLP_HEADERS, OTEL_EXPORTER_OTLP_TIMEOUT and OTEL_EXPORTER_OTLP_COMPRESSION variables. When unset: tracing is off. | -- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full OTLP/HTTP traces URL, used as is and taking precedence over OTEL_EXPORTER_OTLP_ENDPOINT; either one turns tracing on. When unset: OTEL_EXPORTER_OTLP_ENDPOINT plus /v1/traces. | -- |
| `OTEL_SERVICE_NAME` | The service.name every exported span carries. | `proxy-smart-backend` |
| `OTEL_TRACES_SAMPLER` | Which requests are traced. The parentbased_ samplers follow the sampling decision of an incoming traceparent and apply the rest to requests that start a trace. An unrecognised value falls back to the default. | `parentbased_traceidratio` |
| `OTEL_TRACES_SAMPLER_ARG` | Share of traces sampled by traceidratio and parentbased_traceidratio, from 0 to 1. A value outside that range falls back to the default. | `0.1` |
<!-- /guido:fields -->

## TLS

<!-- guido:fields #tls -->
| Variable | Description | Default |
|---|---|---|
| `TLS_CERT_FILE` | Path to a PEM certificate (chain) so the backend serves HTTPS itself. Normally TLS ends at a reverse proxy or load balancer and this stays unset. | -- |
| `TLS_KEY_FILE` | Path to the PEM private key matching TLS_CERT_FILE, for serving HTTPS directly from the backend. | -- |
| `UPSTREAM_MTLS_CA_FILE` | Path to the PEM CA certificate that signed the upstream servers' certificates, used to verify the hosts in UPSTREAM_MTLS_HOSTS. Takes precedence over UPSTREAM_MTLS_CA_PEM. | -- |
| `UPSTREAM_MTLS_CA_PEM` | The same CA certificate as inline PEM, for platforms that inject secrets as environment variables. | -- |
| `UPSTREAM_MTLS_CERT_FILE` | Path to the PEM client certificate the backend presents to the FHIR and DICOMweb servers in UPSTREAM_MTLS_HOSTS. A client certificate an admin sets for one FHIR server takes precedence. Set it together with UPSTREAM_MTLS_KEY_FILE. | -- |
| `UPSTREAM_MTLS_CERT_PEM` | The same client certificate as inline PEM. Set it together with UPSTREAM_MTLS_KEY_PEM. | -- |
| `UPSTREAM_MTLS_HOSTS` | Comma-separated upstream hosts that get the client certificate and CA above, only over https. A leading dot covers every subdomain. Leave unset and no upstream gets them. | -- |
| `UPSTREAM_MTLS_KEY_FILE` | Path to the PEM private key of UPSTREAM_MTLS_CERT_FILE. | -- |
| `UPSTREAM_MTLS_KEY_PEM` | The same private key as inline PEM, matching UPSTREAM_MTLS_CERT_PEM. | *secret* |
<!-- /guido:fields -->

## AWS Marketplace

Only a deployment from the paid AWS Marketplace listing sets `MARKETPLACE_PRODUCT_CODE`. The task role needs `aws-marketplace:RegisterUsage`, and `AWS_REGION`, when set, must be the task's region.

<!-- guido:fields #aws-marketplace -->
| Variable | Description | Default |
|---|---|---|
| `AWS_REGION` | AWS region the backend calls AWS Marketplace metering in. ECS sets it for every task; a CloudFormation template may set it explicitly. When unset: the AWS SDK default region chain. | -- |
| `MARKETPLACE_PRODUCT_CODE` | AWS Marketplace product code of a paid container listing (the product code, not the prod- product ID). Set, the backend registers with AWS Marketplace metering at start (RegisterUsage, with the ECS task role in AWS_REGION) and refuses to start when metering refuses it; throttling is retried. Leave unset outside a Marketplace deployment. | -- |
<!-- /guido:fields -->

## Email

<!-- guido:fields #email -->
| Variable | Description | Default |
|---|---|---|
| `EMAIL_FROM` | Sender of the backend's email and of the Keycloak realm's email when RESEND_API_KEY or SMTP_HOST is set: an address, or Name &lt;address&gt;. The mail service must accept it (a domain verified with Resend, or an identity verified in Amazon SES). A bare address is named after BRAND_NAME. When unset: BRAND_NAME &lt;noreply@HOST&gt;, HOST being the host of BASE_URL. | -- |
| `RESEND_API_KEY` | Resend API key for transactional email. When set, the backend sends its own emails through Resend from EMAIL_FROM and configures the Keycloak realm to use Resend SMTP with that sender and password reset enabled; a realm SMTP server other than Resend is left alone. Takes precedence over SMTP_HOST. When neither is set, emails are skipped. | *secret* |
| `SMTP_HOST` | SMTP server for transactional email when RESEND_API_KEY is unset, such as email-smtp.us-east-1.amazonaws.com for Amazon SES. When set, the backend sends its own emails through it from EMAIL_FROM and configures every Keycloak realm it reconciles, tenant realms included, to send through it with password reset enabled. When unset, no SMTP server is configured. | -- |
| `SMTP_PORT` | Port of SMTP_HOST. 465 connects with TLS from the first byte; any other port requires STARTTLS. | `587` |
| `SMTP_USER` | User name for SMTP_HOST, such as the SMTP user of Amazon SES. When unset: the server is used without authentication. | -- |
| `SMTP_PASSWORD` | Password of SMTP_USER. | *secret* |
<!-- /guido:fields -->

## Source offer (AGPL)

<!-- guido:fields #source-offer-agpl -->
| Variable | Description | Default |
|---|---|---|
| `SOURCE_COMMERCIAL_CONTACT` | Contact address for commercial licensing published by the /source route and /.well-known/agpl-source. Forks and self-hosters can set their own contact. | `hello@maxhealth.tech` |
| `SOURCE_LICENSE` | SPDX license expression published in the AGPL section 13 source offer. Change it only if your fork is distributed under different terms. | `AGPL-3.0-or-later OR LicenseRef-Commercial` |
| `SOURCE_REPOSITORY_URL` | Repository URL offered to network users as the corresponding source under AGPL section 13. Set it to your fork when you run modified code. | `https://github.com/proxy-smart/proxy-smart` |
<!-- /guido:fields -->

## Development only

<!-- guido:fields #development-only -->
| Variable | Description | Default |
|---|---|---|
| `ALLOW_DEV_AUTH_BYPASS` | Lets a signed-in user without an admin role (or without realm-management roles) use the admin API anyway, logging a warning. Only for local development; the backend refuses to start when this is true and NODE_ENV=production. | -- |
| `ALLOW_DEV_FIXTURE_SECRET` | In production the backend refuses to start when KEYCLOAK_ADMIN_CLIENT_SECRET equals the public dev fixture secret from keycloak/realm-export.json. Setting this to true skips that check, which only the compliance test suite should do. | -- |
| `DOCKER` | When set to any non-empty value, the HTTP server listens on all interfaces (0.0.0.0) instead of localhost. Only needed for a container that runs without NODE_ENV=production, since production already listens on all interfaces. | -- |
<!-- /guido:fields -->

## Build metadata

<!-- guido:fields #build-metadata -->
| Variable | Description | Default |
|---|---|---|
| `BUILD_SHA` | Git commit the image was built from, appended to the reported version as +sha. Values that are not a 7 to 40 character hex string are ignored. Set by the platform or build, not by an operator. | -- |
| `BUILD_VERSION` | Release version the image was built as, reported instead of the base version in package.json. Values that are not a semantic version are ignored. Set by the platform or build, not by an operator. | -- |
| `GITHUB_SHA` | Commit SHA provided by GitHub Actions, used as the build commit when BUILD_SHA is unset. Values that are not a 7 to 40 character hex string are ignored. Set by the platform or build, not by an operator. | -- |
| `JWT_AUDIENCE` | Value written as x-audience into the exported OpenAPI document by the export-openapi build script. It does not affect token validation at runtime. When unset: BASE_URL. Set by the platform or build, not by an operator. | -- |
<!-- /guido:fields -->
