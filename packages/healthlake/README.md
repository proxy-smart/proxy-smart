# @proxy-smart/healthlake

Put an [AWS HealthLake](https://aws.amazon.com/healthlake/) data store behind Proxy Smart. Apps keep talking to Proxy Smart, which enforces its own scopes, consent and audience rules and forwards each request with the caller's token. HealthLake validates that token through this package's function and enforces the token's SMART scopes again.

## 1. The token-validation function

Deploy `src/lambda.ts` (export `handler`, Node.js 22, bundled with esbuild or `bun build --target node --format esm`) as a Lambda function with a 1-second timeout. HealthLake invokes it for every request and allows it under one second; a cold start (about 0.9 s) does not fit and fails with `424 Timeout during custom Idp execution`, so give it provisioned concurrency.

| Variable | Meaning |
|---|---|
| `PROXY_SMART_FHIR_BASE_URL` | The Proxy Smart FHIR base URL of this server. Its SMART configuration names the issuer and the keys tokens are checked against. |
| `HEALTHLAKE_ROLE_ARN` | The role HealthLake assumes to serve an authorized request (trusts `healthlake.amazonaws.com`, allows the HealthLake actions on the data store). |
| `HEALTHLAKE_DATASTORE_ENDPOINTS` | Comma-separated data store endpoints the function answers for. Empty answers for all. |
| `TOKEN_AUDIENCE` | Optional, recommended: the `aud` a token must carry, so tokens Proxy Smart issued for other resources do not pass. |

A token is authorized when it is signed by a key Proxy Smart publishes, names Proxy Smart's issuer, has not expired and carries at least one SMART resource scope (v1 `patient/Observation.read` or v2 `patient/Observation.rs`). Only resource scopes reach HealthLake.

## 2. The data store

Create the data store with an identity provider configuration that points at Proxy Smart, generated from what Proxy Smart publishes rather than copied:

```sh
bun run identity-provider https://api.example.com/proxy-smart-backend/hapi-fhir-server/R4 \
  arn:aws:lambda:us-east-1:123456789012:function:healthlake-token-validation > identity_provider_configuration.json

aws healthlake create-fhir-datastore --datastore-type-version R4 \
  --identity-provider-configuration file://identity_provider_configuration.json \
  --sse-configuration '{"KmsEncryptionConfig":{"CmkType":"AWS_OWNED_KMS_KEY"}}'
```

Pass `--v1` for SMART v1 scopes only. The function's resource policy must allow `healthlake.amazonaws.com` to invoke it.

## 3. Register it in Proxy Smart

Add the data store endpoint (`https://healthlake.<region>.amazonaws.com/datastore/<id>/r4`) as a FHIR server in the admin UI or through `POST /admin/fhir-servers`.

## Library use

```ts
import { createHealthLakeAuthorizer, healthLakeIdentityProvider } from '@proxy-smart/healthlake'
```
