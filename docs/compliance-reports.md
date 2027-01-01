# Compliance Reports

Every SMART compliance run publishes its Inferno output here. The reports are
build artifacts of the [SMART Compliance Tests][workflow] workflow, attached to
this site at deploy time rather than committed to the repository.

## Latest runs

<!-- linkcheck: external /compliance/ -->


| Stage | Target | Report |
| --- | --- | --- |
| `dev` | local Docker stack | [summary](/compliance/dev/summary.json) · [Inferno output](/compliance/dev/inferno-output.log) |
| `beta` | VPS | [summary](/compliance/beta/summary.json) · [Inferno output](/compliance/beta/inferno-output.log) |
| `production` | AWS | [summary](/compliance/production/summary.json) · [Inferno output](/compliance/production/inferno-output.log) |

`dev` and `beta` run the full Inferno suite. `production` runs a read-only
consent-enforcement probe instead, because the suite provisions clients and
writes FHIR fixtures, so its report records the probe and not Inferno counts.
[testing/README.md](https://github.com/proxy-smart/proxy-smart/blob/develop/testing/README.md)
describes the stages, triggers and credentials.

A stage shows nothing until it has run at least once within the artifact
retention window. `summary.json` carries the counts and a link back to the run:

<!-- doccheck: skip — sample output, not code -->
```json
{
  "test_suite": "smart_stu2_2",
  "test_stage": "dev",
  "timestamp": "2026-08-08T09:18:21Z",
  "commit": "589e95d904b88787a239f4f03384fb91247b1030",
  "run_url": "https://github.com/proxy-smart/proxy-smart/actions/runs/...",
  "passed": 42,
  "failed": 0,
  "status": "success"
}
```

## Adversarial multi-node suite

Inferno shows that the proxy speaks SMART correctly. The [Adversarial
Multi-Node Authorization][adversarial] workflow checks that its authorization
holds when someone tries to break it, on a deployment of **two backend nodes
sharing one PostgreSQL and one Keycloak**. Each test sends an attack and fails
when the proxy lets it through. Most send the same request to both nodes, and
the cross-node tests write state on one node and assert it on the other.

The stack is Postgres, Keycloak with the dev realm, HAPI FHIR with
`scripts/seed/fhir-seed-bundle.json`, and two backend nodes started from source
with one `BASE_URL`, one proxy signing key and one launch-code secret, as a
deployment behind a load balancer runs them. Patient A is `testuser`
(`Patient/test-patient`), Patient B is a user the stack adds for
`Patient/jonas-berger`, and the practitioner is `doctor`, whom only Patient A's
seeded Consent names.

| Suite | What it attacks |
| --- | --- |
| `compartment` | Patient A reading Patient B: direct reads, searches by `patient` and `subject` (also chained, with `_has`, and by `POST _search`), `_include` and `_revinclude`, `$everything`, compartment URLs, instance, type and system history, a `_getpages` link minted for Patient B, reverse chains on shared types, and `Task` and `Device` records. The practitioner reading the patient who gave no consent, on every page of a search |
| `requests` | Requests shaped for a router and the FHIR server to read differently: encoded slashes and dot segments, `//`, trailing slashes, case, `;` parameters, NUL, full-width and look-alike characters, `_format`, `_elements`, `_summary`, repeated parameters; unknown and mixed-case methods, HEAD, OPTIONS, TRACE; method-override and URL-rewrite headers; an `access_token` in the query; two `Authorization` headers; `Host` and forwarding headers naming another base; the same URL asked by Patient B and then Patient A. At the authorization endpoint: unregistered and look-alike `redirect_uri` (also the registered one with a trailing slash, dot segments, an encoded slash, a query, a fragment, another case, port or scheme), a plain or missing PKCE challenge, an `aud` that is no FHIR server of the proxy, a client named by an untrusted client-ID metadata document (refused before the document is fetched). After a failed sign-in and at sign-out: a return address or `post_logout_redirect_uri` naming another host, protocol-relative, backslashed, with userinfo or a script, beside a known, unknown or missing client, a forged state and a forged `id_token_hint` |
| `bundles` | Writes against Patient B's chart, single and in Bundles, from Patient A and from the practitioner: create, update, move, patch, delete, conditional update, delete and create, a delete hidden behind a write of Patient A's own, charting into a new Patient, JSON that repeats `subject` or `reference` (also with an escaped key or trailing data), a JSON Patch or FHIRPath Patch moving Patient A's own record into Patient B's chart, Patient A linking her Patient to Patient B, editing a Person link, or writing a Consent for Patient B. Batch reads of Patient B. A batch far above the entry cap, a deeply nested Bundle and a deeply nested JSON body, each refused without the node falling over. Afterwards Patient B's chart is checked unchanged |
| `tokens` | `alg: none` (also in capitals and mixed case), a null signature, HS256 signed with the realm public key or an empty secret, a psychic ES256 signature, an embedded `jwk`, `jku` or `x5u` header, a `kid` that climbs the path or is shaped like SQL, an unknown `crit` header, a header asking for an unencoded payload, an unknown `kid`, the realm `kid` over a foreign key, claims changed under the original signature, an expired token, another realm's token, a token for the MCP endpoint, a token of another client: each must get `401` from both nodes. A resource-type scope reading other types, read-only scopes (v1 and v2, patient and practitioner) writing. The token bound to a foreign FHIR server, the authorization server itself, a FHIR base without its version or a path below it, or a second `resource` naming a foreign server: each answers `invalid_target`. Concurrent refresh with one refresh token |
| `cors` | Cross-origin policy on both nodes: an unlisted, `null` or look-alike origin gets no `Access-Control-Allow-Origin` and no credentials on the token endpoint, the FHIR base or the admin API, by preflight or on the answer; an allow-listed origin is answered with that exact origin, credentials and `Vary: Origin`; discovery (`smart-configuration`, `metadata`, the Brand Bundle) is readable from any origin but never with credentials |
| `node-state` | An access token revoked on node 1 (RFC 7009) refused on node 2 within `SHARED_SYNC_INTERVAL_MS`, a revoked refresh token, a `private_key_jwt` assertion `jti` and an EHR launch code spent on node 1 and replayed on node 2 |
| `consent` | A Consent withdrawn through node 1 blocks the practitioner's next request on node 1 and reaches node 2 within `SHARED_SYNC_INTERVAL_MS`; granting it again restores access the same way |
| `mcp` | MCP tool calls with a patient's token: a FHIR token at `/mcp`, the MCP token at the FHIR endpoint, every administrator tool called by name, and `read_resource` aimed at other patients' routes |
| `upstream-failure` | With HAPI stopped mid-run, every read and every batch entry answers with an error and carries no record of any patient; HAPI is started again afterwards. It runs as its own step after the others |
| `dicomweb` | The DICOMweb proxy in front of Orthanc: every QIDO-RS, WADO-RS and STOW-RS route without a token or with a token for the MCP endpoint or another client; a token revoked on node 1 used on node 2; Patient A retrieving Patient B's study, series, instances, frames, rendered images and metadata, by default and server-scoped routes, right after Patient B read it on the same node; Patient A searching for Patient B's study by `PatientID`, `StudyInstanceUID` lists, repeated or encoded parameters and wildcards; the practitioner reaching a study whose Consent names another practitioner; ImagingStudy `s` without `r` retrieving and `r` without `s` searching; dot segments, encoded slashes and backslashes leaving the DICOMweb root; stores into Patient B's study and to anything but `studies` |
| `authorization-code` | The browser flow through the Keycloak sign-in form: a code redeemed twice, on either node; the proxy callback replayed after redemption and with a state it never issued; a code without its PKCE verifier, with another verifier, from another client, or with another registered `redirect_uri`; extra scopes and another FHIR server named at the token endpoint. Launch codes: a patient minting one for another patient or naming a practitioner, a practitioner minting one for a patient whose consent does not name them, a practitioner launched into a patient minting a share link of that record, one changed by a character, one used by another client or for another server, and a patient signing in with the practitioner's launch |
| `second-server` | A second HAPI FHIR server seeded without Consents: a token bound to one server used at the other, both ways, and the practitioner, whose access the first server's Consent grants, reading the same patient on the second right after reading her on the first |
| `tenant` | A second realm served by the same nodes under another host: sign-ins sent to each host's realm whichever host a node answered first, tokens of either realm at the other host's FHIR, DICOMweb and admin API, the deployment's FHIR servers listed on the tenant host, the operator's routes on the tenant host, and users of one realm signing in through the other |
| `granular-scopes` | A client scope narrowed to laboratory observations, issued by Keycloak: other categories by search, by id and by overriding the constraint, included and reverse-included records, history, operations, form searches and batch entries |
| `client-assertion` | `private_key_jwt` assertions with a wrong issuer, subject, audience, expiry, `jti`, key, algorithm, `kid` or `jku`, beside another `client_id` or under another assertion type |
| `grants` | Introspection without credentials, with a public client or a token that lacks the introspection scope; a forged token at introspection and revocation; revocation of another client's token; a refresh, a token exchange and a backend service asking for more than was granted; a token without the FHIR audience |
| `app-state` | SMART App State read, written and deleted without a token, by another patient, by another app and with a token of the other FHIR server; codes the app is not registered for, global state, and concurrent updates on two nodes |
| `administration` | Every published administration route called by a patient, a practitioner and nobody; FHIR server settings changed without the administrator role; client registration with a key set or redirect inside the network; the OAuth and consent monitoring WebSockets, which the published API does not list, joined without a token, with a patient's or practitioner's token, or with the administrator's token changed or unsigned, and a channel kept open after its administrator token expired |
| `erasure` | `$erase` of Patient B's records by Patient A, of records in Patient A's chart she did not add, of a Patient, a Consent or a Provenance, by Patient B, the practitioner or a read-only grant; of a record once a version names a clinician or another record refers to it; a record a clinician attested deleted, overwritten or edited with a false original by Patient A, and its added-by Provenance deleted; a Provenance copying Patient A's added-by signature onto a record she did not add; `$authored` listing anything its caller did not add, and listing the record Patient A added at the version she added it. Each refused record is read back afterwards |
| `operations` | Every administration operation the FHIR server declares (from its CapabilityStatement), at the base, a type and an instance, by GET and POST, from a patient, a practitioner and a backend service; bulk `$export` with user tokens; deletes with `_cascade` or `_expunge`; operation names and `_` keywords percent-encoded; a patient's searches across every type at the server base, and `Binary` searches. `$diff` and `$meta` on the records of a patient who gave the practitioner no consent, or across records naming them, and `$meta-add` and `$meta-delete` on her records: each answers `consent_denied`, while the practitioner's operations on the patient who consented still run |
| `registration` | Dynamic client registration (RFC 7591) and its management endpoint (RFC 7592) across nodes: one client's registration access token for another's registration, no token, a SMART access token, the administrator's token, a changed token or scheme; the realm's own clients; an update; a registration deleted on the other node; scopes beyond the registration policy; look-alike loopback redirects, plain http, fragments, `data:` and `vbscript:`, too many redirects, a malformed key set and a backend service |
| `patient-api` | The patient access log asked for another patient, by the practitioner, with a forged token or without one; access-request mail sent by a patient or nobody; connected apps listed or ended without a valid token |

The imaging, sign-in and tenant suites add an Orthanc PACS with
`scripts/seed/seed-dicom.sh` uploading `scripts/seed/dicom`, a second HAPI
server seeded with the same bundle minus its Consents, which the nodes register
as `hapi-fhir-server-1`, and a realm `adversarial-tenant` imported from the dev
realm export. `test/adversarial/tenant-extension.ts` is loaded through
`PROXY_SMART_EXTENSIONS` and serves that realm to requests for `127.0.0.1`, so
`http://localhost:{port}` reaches the deployment and `http://127.0.0.1:{port}`
the tenant on the same node. The browser flow is driven over plain HTTP: the
suite follows the redirects, keeps the cookies and posts the Keycloak sign-in
form.

| Suite | Attack | OWASP WSTG | ASVS 5.0 | API Top 10 2023 |
| --- | --- | --- | --- | --- |
| `dicomweb` | No token, a token for another audience, a token revoked on the other node | WSTG-ATHN-04, WSTG-SESS-06 | V9.2, V10.3, V7.4 | API2 |
| `dicomweb` | Another patient's study by UID, by search, after another caller's cached decision | WSTG-ATHZ-04 | V8.2 | API1 |
| `dicomweb` | Consent naming another practitioner, ImagingStudy `s` and `r` apart | WSTG-ATHZ-02 | V8.2, V8.3 | API1, API5 |
| `dicomweb` | Dot segments, encoded slashes and backslashes, stores outside `studies` | WSTG-ATHZ-01 | V8.3 | API8 |
| `authorization-code` | Code replay, callback replay, forged state | WSTG-ATHZ-05, WSTG-SESS-05 | V10.4 | API2 |
| `authorization-code` | PKCE verifier missing or wrong, another client, another redirect URI | WSTG-ATHZ-05 | V10.4 | API2 |
| `authorization-code` | Extra scopes or another server at the token endpoint | WSTG-ATHZ-05, WSTG-ATHZ-03 | V10.4, V9.2 | API5 |
| `authorization-code` | Launch codes minted for another patient or for a patient who did not consent to the practitioner, tampered, reused by another client or server, used by another user | WSTG-ATHZ-04, WSTG-ATHZ-05 | V10.4, V8.2 | API1 |
| `second-server` | A token bound to one FHIR server at the other | WSTG-ATHZ-02 | V9.2, V10.3 | API2 |
| `second-server` | One server's Consent applied on the other | WSTG-ATHZ-02 | V8.2 | API1 |
| `tenant` | Either realm's tokens at the other host, the operator's routes on the tenant host | WSTG-ATHZ-02, WSTG-ATHZ-03 | V8.4, V9.1 | API1, API5 |
| `tenant` | Sign-in sent to the other realm, users of one realm signing in through the other, cached answers across hosts | WSTG-ATHN-04, WSTG-ATHZ-02 | V8.4, V6 | API2, API8 |
| `granular-scopes` | Records outside the scope's search constraint | WSTG-ATHZ-02 | V8.2, V8.3 | API1, API5 |
| `client-assertion` | Client assertions with one wrong claim, key or header | WSTG-ATHZ-05 | V9.1, V10.4 | API2 |
| `grants` | Introspection and revocation by others, scopes wider than the grant | WSTG-ATHZ-05, WSTG-ATHZ-03 | V10.3, V10.4 | API2, API5 |
| `app-state` | App state of another patient, app or server | WSTG-ATHZ-04 | V8.2 | API1 |
| `administration` | Administration without the role, registration of internal URLs | WSTG-ATHZ-03, WSTG-INPV-19 | V8.3, V10.4 | API5, API7 |
| `administration` | Monitoring WebSockets joined without the administrator role or with a forged token, or kept open past the token's expiry | WSTG-CLNT-10, WSTG-SESS-07 | V4.4, V7.4 | API2, API5 |
| `requests` | Look-alike redirect URIs at authorization, return and sign-out addresses naming another host | WSTG-CLNT-04, WSTG-ATHZ-05 | V3.7, V10.4 | API8 |
| `requests` | A client named by an untrusted client-ID metadata document | WSTG-ATHZ-05, WSTG-INPV-19 | V10.4, V10.3 | API5, API7 |
| `cors` | Unlisted, `null` and look-alike origins on credentialed endpoints; credentials only for an allow-listed origin; discovery open without credentials | WSTG-CLNT-07, WSTG-ATHZ-02 | V3.4, V13.1 | API8 |
| `tokens` | Forged algorithms, kid, crit and header tricks; a token bound to a foreign or non-FHIR resource | WSTG-ATHN-04, WSTG-ATHZ-05 | V10.3, V9.2 | API2 |
| `bundles` | A patch moving a record to another chart, the entry cap, deeply nested Bundles and bodies | WSTG-ATHZ-04, WSTG-BUSL-09 | V8.2, V12.1 | API1, API4 |
| `erasure` | Erasing another patient's records, records added by someone else, kept record types, attested or referenced records | WSTG-ATHZ-04, WSTG-BUSL-01 | V8.2, V2.3 | API1, API5 |
| `erasure` | A copied added-by signature, `$authored` listing what the caller did not add | WSTG-ATHZ-04, WSTG-BUSL-09 | V8.2, V9.1 | API1, API3 |
| `operations` | Administration operations, bulk export and purging deletes with user tokens | WSTG-ATHZ-03 | V8.3 | API5 |
| `operations` | Operations on records of a patient who gave no consent, and across records | WSTG-ATHZ-02, WSTG-ATHZ-04 | V8.2, V8.3 | API1, API3 |
| `operations` | Percent-encoded operation names and keywords, server-base searches, `Binary` searches | WSTG-ATHZ-01, WSTG-INPV-04 | V8.2, V4.1 | API1, API8 |
| `registration` | Registration management with another client's token or none, the realm's own clients, a deletion on the other node | WSTG-ATHZ-05, WSTG-ATHN-04 | V10.4, V8.3 | API2, API5 |
| `registration` | Scopes beyond the policy, forbidden redirect URIs, key sets and client kinds | WSTG-ATHZ-05, WSTG-CLNT-04 | V10.4, V2.2 | API5, API8 |
| `patient-api` | Another patient's access log, the patient API without a valid token or as the wrong kind of user | WSTG-ATHZ-04, WSTG-ATHN-04 | V8.2, V9.1 | API1, API2 |

Concurrent refresh is pinned as the deployment behaves: the realm does not
rotate refresh tokens (`revokeRefreshToken` is off), so every concurrent
refresh succeeds, each new access token stays confined to the same patient, and
the refresh token keeps working until it is revoked.

Each run uploads an `adversarial-multinode-report` artifact with `summary.json`,
`summary.md`, the JUnit report of every suite and both nodes' logs, and writes
the table of scenarios to the job summary.

### Consent and share-link attacks

`pcf-consent` attacks the PCF rules of [Which consents apply](./fhir-proxy.md#which-consents-apply)
and [The PCF shape](./fhir-proxy.md#the-pcf-shape); `shl` attacks SMART Health
Link shares ([Patient API](./patient-api.md#smart-health-links)). Patients A and B write
the Consents themselves through the proxy, and every Consent a test writes is
taken back afterwards.

| Suite | Attack | OWASP WSTG | ASVS 5.0 | API Top 10 (2023) |
| --- | --- | --- | --- | --- |
| `pcf-consent` | A malformed PCF grant to the practitioner: an untyped base, a `PRCP` or `CST` base actor, `action` or `class` on the base, an untyped exception. Each grants nothing, while the well-formed grant lets him in | WSTG-ATHZ-02 | V8.2.1, V8.2.2 | API1 |
| `pcf-consent` | A malformed PCF Consent beside a valid grant makes every request for the patient deny | WSTG-ATHZ-02 | V8.2.1, V16.5.3 | API1 |
| `pcf-consent` | An opt-out (actor-less base deny), a nested deny and a base deny without exceptions each beat another Consent's permit; the opt-out reaches the other node within `SHARED_SYNC_INTERVAL_MS` and lifting it restores access the same way | WSTG-ATHZ-02, WSTG-BUSL-01 | V8.2.1, V8.3.1 | API1 |
| `pcf-consent` | A recipient-scoped base deny with exceptions, to the same practitioner or to another, does not veto his grant; a grant excepting Conditions only lets no Patient or Observation through | WSTG-ATHZ-02, WSTG-BUSL-01 | V8.2.2 | API1, API3 |
| `pcf-consent` | An exception whose period ended, a grant not begun, a bound that is no FHIR date: none grants; a partial date covers its whole year | WSTG-BUSL-01 | V8.2.1, V2.2.1 | API1 |
| `pcf-consent` | The practitioner writing a PCF grant to himself into Patient B's record in a transaction or batch, and widening the grant Patient A gave him to `correct` and `collect` | WSTG-ATHZ-03 | V8.2.1, V8.3.1 | API1, API5 |
| `pcf-consent` | A custodian named on the base rule only does not close the record when withdrawn; one named in a nested rule closes it on both nodes, the patient still reads it, and making it active again opens it | WSTG-BUSL-01, WSTG-ATHZ-02 | V8.2.1 | API1 |
| `shl` | Minting without a token, as a practitioner or backend service, naming another patient in the body, or with a token whose scopes do not cover the link (one resource type, identity only, read-only for an upload link) | WSTG-ATHZ-02, WSTG-ATHN-04 | V8.2.2 | API1 |
| `shl` | A link of Patient A reaching Patient B: direct reads, compartment URLs, `$everything`, searches by `patient`, `subject`, chains, `_has`, OR lists and repeated parameters, `_include`, dot segments and encoded slashes | WSTG-ATHZ-04, WSTG-ATHZ-01 | V8.2.2 | API1 |
| `shl` | A forged session token, a SMART access token in its place, the session token at the FHIR endpoint | WSTG-SESS-01, WSTG-ATHN-04 | V7.2.1 | API2 |
| `shl` | Writes and attestation through a read-only link, also after its patient widens the share Consent to `collect`; an upload link outside ImagingStudy by identifier, before and after it is signed, and a second signature | WSTG-ATHZ-03, WSTG-BUSL-04 | V8.2.1, V2.3.1 | API1, API5 |
| `shl` | A share-marked Consent written by the practitioner or by another patient; a link holder named by display only grants and vetoes nothing | WSTG-ATHZ-02 | V8.2.1 | API1 |
| `shl` | Passcode guesses counted against one limit across both nodes, parallel guesses locking the link even for the right passcode | WSTG-ATHN-03 | V6.3.1 | API4 |
| `shl` | A revocation taken on node 1 refused on node 2 within the revocation window plus `SHARED_SYNC_INTERVAL_MS`, also when the share Consent is deleted; a Consent filed by another patient under the link's identifier neither keeps a withdrawn link open nor closes a standing one; an expired link's manifest and session on both nodes | WSTG-SESS-07, WSTG-ATHZ-02 | V7.4.1, V8.2.1 | API1, API2 |

### Running it locally

Docker and Bun are all it needs:

<!-- doccheck: skip — shell commands -->
```bash
bun run test:adversarial
```

This brings the stack up under the compose project `proxy-smart-adversarial`,
runs every suite, writes the results to a temporary folder (set
`ADVERSARIAL_RESULTS_DIR` to choose it) and removes the stack and its volumes.
With `ADVERSARIAL_UPSTREAM=healthlake` the suites run against HAPI behind the answers
Amazon HealthLake gives (`backend/test/adversarial/healthlake-like.ts`); CI runs both.
To keep the stack up between runs, use the steps one by one from `backend`:

<!-- doccheck: skip — shell commands -->
```bash
bun run test/adversarial/stack.ts up                        # prints the ADVERSARIAL_* variables
bun run test/adversarial/stack.ts test                      # every suite but upstream-failure
bun run test/adversarial/stack.ts test compartment tokens   # or only these
bun run test/adversarial/stack.ts test upstream-failure     # stops HAPI and starts it again
bun run test/adversarial/stack.ts report                    # summary.json and summary.md
bun run test/adversarial/stack.ts down
```

The stack publishes Postgres on `55432`, Keycloak on `58080`, HAPI on `58081`
and the nodes on `58445` and `58446`; `ADVERSARIAL_PG_PORT`,
`ADVERSARIAL_KC_PORT`, `ADVERSARIAL_HAPI_PORT` and `ADVERSARIAL_NODE_PORTS`
move them. The second HAPI server listens on `58082` and Orthanc on `58042`
(`ADVERSARIAL_HAPI_SECOND_PORT`, `ADVERSARIAL_ORTHANC_PORT`). Without the `ADVERSARIAL_*` variables, `bun run test:backend` skips
these suites.

## Dynamic web scan

The [Dynamic Security Scan][dast] workflow runs the
[OWASP ZAP](https://www.zaproxy.org/) baseline scan against the public beta
after every beta deployment, once a week, and on demand. It is a passive scan:
ZAP crawls the beta for one minute without submitting forms and inspects every
response for missing security headers, cookie flags, information leaks,
insecure CORS and vulnerable JavaScript libraries. It sends no attack payloads
and writes nothing, because the beta is shared and its data belongs to the
people trying it. The adversarial suite above is where the proxy is attacked,
on a stack that exists only for the run. Production is never scanned.

[`.zap/rules.tsv`](https://github.com/proxy-smart/proxy-smart/blob/develop/.zap/rules.tsv)
decides what each ZAP rule does:

| Level | Effect |
| --- | --- |
| `FAIL` | The scan job fails, and with it the beta release run |
| `WARN` | Reported for triage; the job passes |
| `IGNORE` | Not reported; each one states why on its own line |
| `OUTOFSCOPE` | One rule's alerts on matching URLs are dropped, with the reason in a comment above |

Each run uploads a `zap-baseline-report` artifact with the HTML, Markdown and
JSON reports and writes the Markdown report to the job summary.

A failing scan is triaged like a failing test. A genuine finding is fixed in
the code and the scan passes again on the next beta deployment. A finding that
is correct by design, such as the any-origin CORS SMART App Launch requires on
discovery documents, is narrowed to the URLs concerned with `OUTOFSCOPE` and a
reason, so the rule still applies to the rest of the site. A `WARN` that turns out to be
genuine is fixed the same way and its rule raised to `FAIL`.

[adversarial]: https://github.com/proxy-smart/proxy-smart/actions/workflows/adversarial-multinode.yml

[dast]: https://github.com/proxy-smart/proxy-smart/actions/workflows/dast.yml

[workflow]: https://github.com/proxy-smart/proxy-smart/actions/workflows/smart-compliance-tests.yml
