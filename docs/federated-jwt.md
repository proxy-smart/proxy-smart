# Federated JWT Client Authentication

Proxy Smart uses Keycloak's **Federated JWT** (`client-auth-federated`) feature to authenticate SMART Backend Services clients. Instead of sharing secrets between the proxy and Keycloak, the proxy validates a client's JWT assertion against the client's registered JWKS, then re-signs it with its own key. Keycloak verifies the proxy's signature via an Identity Provider, creating a trust chain.

## Token Flow

```
┌──────────┐       client_assertion (JWT)        ┌────────────┐
│  SMART   │ ──────────────────────────────────►  │   Proxy    │
│  Client  │  iss=clientId, sub=clientId          │   Smart    │
│          │  aud=proxy/auth/token                │  Backend   │
│          │  signed with client's private key    │            │
└──────────┘                                      └─────┬──────┘
                                                        │
                                               1. Validate JWT:
                                                  - structure, exp, jti
                                                  - iss == sub == clientId
                                                  - aud == proxy token URL
                                                  - signature vs client JWKS
                                                        │
                                               2. Re-sign with proxy key:
                                                  - iss = config.baseUrl
                                                  - sub = clientId
                                                  - aud = KC realm issuer
                                                  - kid = proxy-signing-key-1
                                                        │
                                                        ▼
                                                  ┌───────────┐
                                                  │ Keycloak  │
                                                  │           │
                                                  │ 3. "clients with federated-jwt"
                                                  │    auth flow evaluates:
                                                  │    → federated-jwt authenticator
                                                  │    → matches jwt.credential.issuer
                                                  │      to "proxy-smart-signing" IdP
                                                  │    → fetches the proxy JWKS
                                                  │      (PROXY_SIGNING_JWKS_URL)
                                                  │    → verifies proxy signature
                                                  │    → matches jwt.credential.sub
                                                  │      to client's clientId
                                                  │                             
                                                  │ 4. Issues access_token for
                                                  │    service account
                                                  └───────────┘
```

## Configuration

### Keycloak Feature Flag

`client-auth-federated` is on by default in Keycloak, so `Dockerfile.keycloak` does not list it
under `--features`. See [keycloak-features.md](keycloak-features.md) for the flags it does set.

### Identity Provider ("proxy-smart-signing")

An OIDC Identity Provider is created, and corrected when its settings drift, by `ensureProxySigningIdp()` in `backend/src/init/federated-jwt.ts`:

| Setting | Value |
|---------|-------|
| `alias` | `proxy-smart-signing` |
| `providerId` | `oidc` |
| `issuer` | `config.baseUrl` (e.g. `https://beta.proxy-smart.com`) |
| `jwksUrl` | `PROXY_SIGNING_JWKS_URL`, see below |
| `useJwksUrl` | `true` |
| `validateSignature` | `true` |
| `supportsClientAssertions` | `true` |
| `hideOnLogin` | `true` |

`supportsClientAssertions` must be `"true"`. Without it the IdP takes no part in federated-jwt client authentication, and every assertion fails with `invalid_client_credentials` even when signatures and keys are correct.

The JWKS URL is `PROXY_SIGNING_JWKS_URL` when set. Otherwise it is derived as `http://localhost:<PORT>/.well-known/jwks.json` when Keycloak runs on a loopback host, and `http://backend:<PORT>/.well-known/jwks.json` (the compose service name) when it does not. Set the variable wherever Keycloak cannot reach the backend under that name, for example on ECS. A derived loopback URL while Keycloak runs elsewhere is never written; startup logs a warning and keeps the provider as it is.

### Client Authentication Flow

When the realm's client authentication flow has no `federated-jwt` execution, the backend sets one up on startup. Built-in flows cannot be changed, so it:

1. Copies the built-in "clients" flow to **"clients with federated-jwt"**
2. Adds the `federated-jwt` execution and sets it to `ALTERNATIVE`
3. Binds the new flow as the realm's `clientAuthenticationFlow`

Final flow executions:

| Provider | Display Name | Requirement |
|----------|-------------|-------------|
| `client-secret` | Client Id and Secret | ALTERNATIVE |
| `client-jwt` | Signed JWT | ALTERNATIVE |
| `client-secret-jwt` | Signed JWT with Client Secret | ALTERNATIVE |
| `client-x509` | X509 Certificate | ALTERNATIVE |
| **`federated-jwt`** | **Signed JWT - Federated** | **ALTERNATIVE** |

### Client Attributes

Every `private_key_jwt` client, which includes each SMART Backend Services client, carries:

| Attribute | Value | Purpose |
|-----------|-------|---------|
| `clientAuthenticatorType` | `federated-jwt` | Tells KC to use the federated authenticator |
| `jwt.credential.issuer` | `proxy-smart-signing` | Must match the IdP alias |
| `jwt.credential.sub` | Client's own `clientId` | KC matches the JWT `sub` claim to this |
| `jwks.url` with `use.jwks.url=true`, or `jwks.string` with `use.jwks.string=true` | The client's JWKS URL, or its public keys inline | The proxy validates client assertions against these |
| `serviceAccountsEnabled` | `true` | Required for the `client_credentials` grant |

The admin API sets them when it creates or updates a backend service app.

## Startup Initialization

`ensureProxySigningIdp()` runs these steps on every start, each of them idempotent:

1. **Role**: gives the admin service account (`KEYCLOAK_ADMIN_CLIENT_ID`) the `manage-identity-providers` role
2. **IdP**: creates `proxy-smart-signing`, or reconciles the settings above when they drift
3. **Flow**: makes sure the client authentication flow has the `federated-jwt` execution

## Troubleshooting

### Error: `client_not_found`

KC cannot find a client authenticator to handle the assertion. The `federated-jwt` execution is **missing from the client auth flow**.

**Fix:** Check that `clientAuthenticationFlow` points to a flow containing the `federated-jwt` execution:

```
GET /admin/realms/{realm}
→ clientAuthenticationFlow

GET /admin/realms/{realm}/authentication/flows/{flowAlias}/executions
→ look for providerId: "federated-jwt"
```

### Error: `invalid_client_credentials`

KC found the client via `federated-jwt` but failed to verify the JWT. Possible causes:

- IdP JWKS URL is unreachable from Keycloak container (DNS / network issue)
- Proxy signing key doesn't match what's served at `/.well-known/jwks.json`
- `jwt.credential.issuer` doesn't match any IdP alias
- `jwt.credential.sub` doesn't match the JWT's `sub` claim

### Error: `Invalid token audience` (from the proxy)

The client's JWT `aud` claim must be one value, and that value must be the `issuer` in `/.well-known/oauth-authorization-server` (RFC 10070) or the token endpoint, `{BASE_URL}/auth/token` (SMART App Launch 2.2). An `aud` naming anything else, or more than one value, is refused.

### `CODE_TO_TOKEN_ERROR` with `invalid_code` every minute

A status page can check that a client still signs in. It sends the `sign-in-check` header and redeems a made-up code with the client's real assertion. Keycloak authenticates the client, then refuses the code. For such a request the proxy signs its assertion with a `jti` that starts with `sign-in-check.`, and the auth monitoring leaves out the `invalid_code` refusals that carry it. If the check fails in any other way, for example because the client cannot authenticate, the event is still recorded.

### Diagnostic Endpoints

| What | Endpoint |
|------|----------|
| Registered authenticator providers | `GET /admin/serverinfo` → `providers["client-authenticator"]` |
| Flow executions | `GET /admin/realms/{realm}/authentication/flows/{alias}/executions` |
| Realm binding | `GET /admin/realms/{realm}` → `clientAuthenticationFlow` |
| Client config | `GET /admin/realms/{realm}/clients?clientId={id}` |
| Backend JWKS | `GET /.well-known/jwks.json` |
| KC events | `GET /admin/realms/{realm}/events?type=CLIENT_LOGIN_ERROR` |

## Related Files

| File | Purpose |
|------|---------|
| `Dockerfile.keycloak` | Feature flags built into the Keycloak image |
| `backend/src/init/federated-jwt.ts` | `ensureProxySigningIdp()`: role, IdP and flow setup |
| `backend/src/lib/proxy-signing.ts` | `signProxyAssertion()`: creates proxy-signed JWTs |
| `backend/src/routes/auth/backend-services.ts` | `translateClientAssertion()`: validates the client JWT and re-signs it |
| `backend/src/routes/auth/oauth/token.ts`, `introspection.ts`, `revocation.ts` | Token, introspection and revocation endpoints: translate a `client_assertion` before calling Keycloak |
| `keycloak/realm-export.json` | Client definitions with `federated-jwt` attributes |
