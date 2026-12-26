# Threat model

## What this project does and where untrusted input enters

Proxy Smart is a SMART on FHIR authorization proxy for health data. It sits between SMART apps and upstream FHIR servers and DICOMweb archives, in front of Keycloak, and decides on every request whether the caller may read or write the data. A flaw here exposes patient records, so authorization bugs matter most.

The code that matters is `backend/` (Bun, Elysia) and the workspace packages it uses: `packages/guards`, `packages/auth`, `packages/extension-api`, `packages/app-store`, `packages/site-kit`. `docs/fhir-proxy.md`, `docs/oauth-authentication.md`, `docs/dicomweb-proxy.md` and `docs/app-state.md` describe the intended behavior; treat any difference between them and the code as worth a look.

Untrusted input:

- Every HTTP request from SMART apps, browsers and backend services: the FHIR proxy (`backend/src/routes/fhir.ts`, `backend/src/lib/fhir-*`), the OAuth and SMART endpoints (`backend/src/routes/auth/`), dynamic client registration and Client ID Metadata Documents, the patient API (`backend/src/routes/api/`, SMART Health Links included), app state, the MCP endpoint, the WebSocket endpoints and DICOMweb (`backend/src/routes/dicomweb.ts`, uploads parsed in `backend/src/lib/dicom-part10.ts`).
- Bearer tokens: signature, `alg`, `kid`, issuer, expiry, `aud`, `azp`, scopes, `fhirUser` and launch context are all attacker-supplied until verified.
- Documents the proxy fetches on a client's behalf: client metadata documents and JWKS URLs. Treat these fetches as an SSRF surface.
- Responses from upstream FHIR servers are semi-trusted: the proxy filters and rewrites them, and a bug there can leak data the caller may not see.

Trusted: Keycloak and its admin API, the deployment's environment variables, and administrators holding the `proxy-smart-admin` role.

## Components that matter most / least

Most important:

- The request pipeline in `docs/fhir-proxy.md`: token validation, audience binding, operation policy, client server access, scope enforcement, role-based filtering, consent enforcement (`backend/src/lib/consent/`), and the per-entry checks of batch and transaction bundles.
- The OAuth layer: authorize and token handling, resource indicators (RFC 8707), token exchange, client authentication (`private_key_jwt`, client secrets), PKCE, redirect URI handling and dynamic registration.
- The admin API guard (`backend/src/lib/admin-auth-guard.ts`) and every route under `backend/src/routes/admin/`.

Less important but in scope: branding, the app store page, documentation routes, monitoring routes.

Out of scope: `docs/`, `testing/`, `scripts/` (seed data and CI helpers), `deploy/`, `fhir/` (implementation guide build), `keycloak/` themes, `packages/patient-picker` and `packages/cli`. The `docker-compose*.yml` files are local and beta stacks with development defaults; credentials in them are not findings.

## Packages this build leaves out

`@max-health-inc/fhir-smart`, `@proxy-smart/consent-fhir` and `@babelfhir-ts/*` come from registries that need a token, so the scanner image does not install them. The backend files that import them (for example `backend/src/lib/consent/provision-rules.ts`, `backend/src/lib/capability-security.ts`, `backend/src/lib/fhir-authorship.ts`) can be read but not run, and tests that load them fail. A missing module is not a finding.

## How to exercise it

- `cd backend && bun test --isolate` runs the unit tests; they need no network. Tests are in `backend/test/`.
- `backend/test/adversarial/` is an attack suite against a full stack (Keycloak, HAPI FHIR, Orthanc). That stack cannot start offline, but its files (tokens, requests, compartment, consent, bundles, upstream failure, MCP and others) show which attacks are already covered; a variant that gets past one of them is a finding.
- The enforcement modes of each pipeline stage are declared in `backend/src/lib/access-posture.json`. Production enforces scopes, role-based filtering, audience binding and consent; `tenantIsolation` is disabled because a deployment serves one tenant.

## How you rate severity

- Critical: reading or changing patient data without a valid token; forged or unsigned tokens accepted; remote code execution; taking over the admin API without admin credentials.
- High: an authenticated caller reading or writing data outside what its token, patient compartment, server restriction or consent allows; scope or role escalation; a token for one FHIR server accepted by another while audience binding is enforced; a non-admin reaching an admin route; an open redirect or similar flaw that leaks authorization codes or tokens; SSRF that reaches internal services; stored XSS in pages the backend serves to signed-in users.
- Medium: a single request that exhausts memory or CPU; leaking configuration that is not a secret and not patient data; actions that skip the audit or access log; reflected XSS.
- Low: missing hardening headers, verbose errors without secrets or patient data, timing differences without a demonstrated attack.

## Anything to leave alone

- Behavior in `audit-only` or `disabled` modes. An administrator sets these on purpose, and they log what `enforce` would refuse.
- What an administrator with `proxy-smart-admin` can do through the admin API.
- Bugs in Keycloak, HAPI FHIR, Orthanc or other dependencies, unless Proxy Smart's own code makes them reachable.
- Missing rate limits and other infrastructure controls (TLS, WAF, network policy): the deployment owns those. A bypass of the limits `backend/src/lib/rate-limit.ts` applies to the OAuth and registration endpoints is in scope (medium).
