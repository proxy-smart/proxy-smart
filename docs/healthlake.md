# AWS HealthLake

Proxy Smart can sit in front of an [AWS HealthLake](https://aws.amazon.com/healthlake/) data store like in front of any FHIR server. Apps sign in at Proxy Smart and call its FHIR proxy; Proxy Smart enforces scopes, consent and audience rules and forwards each request with the caller's token. A SMART-enabled data store then validates that token through a Lambda function and enforces the token's SMART scopes a second time.

`@proxy-smart/healthlake` provides that function and the data store's identity provider configuration.

## Set it up

1. **Deploy the token-validation function.** Bundle the `handler` export of `@proxy-smart/healthlake/lambda` (Node.js 22, for example `bun build --target node --format esm`) and deploy it as a Lambda function with a 1-second timeout. Give it provisioned concurrency: HealthLake allows it less than one second per request, and a cold start (issuer discovery and the key fetch, about 0.9 s from us-east-1) does not fit, so a request that lands on one fails with `424 Timeout during custom Idp execution`. Its resource policy must let `healthlake.amazonaws.com` invoke it. It reads:

   | Variable | Meaning |
   |---|---|
   | `PROXY_SMART_FHIR_BASE_URL` | The Proxy Smart FHIR base URL of this server. Its SMART configuration names the issuer and the keys tokens are checked against. |
   | `HEALTHLAKE_ROLE_ARN` | The role HealthLake assumes to serve an authorized request. It trusts `healthlake.amazonaws.com` and allows the HealthLake actions on the data store. |
   | `HEALTHLAKE_DATASTORE_ENDPOINTS` | Comma-separated data store endpoints the function answers for. Empty answers for all. |
   | `TOKEN_AUDIENCE` | Optional, recommended: the `aud` a token must carry, so tokens Proxy Smart issued for other resources do not pass. |

2. **Create the data store** with an identity provider configuration generated from what Proxy Smart publishes:

   ```sh
   bun run --cwd packages/healthlake identity-provider \
     https://api.example.com/proxy-smart-backend/hapi-fhir-server/R4 \
     arn:aws:lambda:us-east-1:123456789012:function:healthlake-token-validation \
     > identity_provider_configuration.json

   aws healthlake create-fhir-datastore --datastore-type-version R4 \
     --identity-provider-configuration file://identity_provider_configuration.json \
     --sse-configuration '{"KmsEncryptionConfig":{"CmkType":"AWS_OWNED_KMS_KEY"}}'
   ```

   It uses `SMART_ON_FHIR` with `permission-v2`; pass `--v1` for SMART v1 scopes only.

3. **Register the data store** as a FHIR server, with the endpoint `https://healthlake.<region>.amazonaws.com/datastore/<id>/r4`, in the admin UI or through `POST /admin/fhir-servers`.

## What the function accepts

A request is authorized when its token is signed by a key Proxy Smart publishes, names Proxy Smart's issuer, has not expired, carries the configured audience if one is set, and holds at least one SMART resource scope. HealthLake receives only the resource scopes (v1 `patient/Observation.read`, v2 `patient/Observation.rs`, v2.2 filters such as `system/Patient.rs?active=true`), with `aud` set to the data store endpoint it named. Everything else gets `isAuthorized: false`; an event without a token or endpoint gets the empty answer.

The issuer and key set location are read from Proxy Smart's SMART configuration and reused for ten minutes, so a moved issuer is followed without redeploying the function.

## Verified against a real data store

A SMART data store (Synthea preload) created from a Proxy Smart beta configuration served a Proxy Smart `client_credentials` token with `system/*.read`: reads returned 200 in about half a second, a write was refused by HealthLake with `Insufficient SMART scope permissions`, and a cold start failed with the timeout above.

## Reference

| Export | What it is |
|---|---|
| `createHealthLakeAuthorizer(config)` | The token-validation function for a data store behind Proxy Smart, configured by a `HealthLakeAuthorizerConfig`; returns a `HealthLakeAuthorizer`. |
| `HealthLakeAuthorizer` | The function HealthLake invokes, plus `prime()`, which discovers the issuer and fetches the keys ahead of the first request (the Lambda entry calls it during init). |
| `HealthLakeAuthorizerConfig` | `fhirBaseUrl`, `roleArn`, optional `datastoreEndpoints`, `audience`, and the `fetchFn` / `now` seams for tests. |
| `HealthLakeEvent` | What HealthLake sends: `datastoreEndpoint`, `operationName`, `bearerToken`. |
| `HealthLakeResponse` | The answer: `authPayload` plus `iamRoleARN`, or an empty object. |
| `HealthLakeAuthPayload` | `iss`, `aud`, `iat`, `nbf`, `exp`, `isAuthorized`, `uid`, `scope`, as HealthLake reads them. |
| `resourceScopes(scope)` | The SMART resource scopes of a token's `scope` claim. |
| `healthLakeIdentityProvider(fhirBaseUrl, lambdaArn, options)` | The data store's `HealthLakeIdentityProviderConfiguration`, built from Proxy Smart's SMART configuration. |
| `HealthLakeIdentityProviderConfiguration` | `AuthorizationStrategy`, `FineGrainedAuthorizationEnabled`, `IdpLambdaArn` and the `Metadata` JSON string. |
| `IdentityProviderOptions` | `v2` (default true) and `fetchFn`. |
| `handler` | The Lambda entry point in `@proxy-smart/healthlake/lambda`. |
| `configFromEnv()` | Reads the variables above into a `HealthLakeAuthorizerConfig`. |
