# FHIR Proxy

The FHIR proxy is the core component of Proxy Smart. It sits between SMART apps and upstream FHIR servers, providing authentication, authorization, consent enforcement, and capability-aware request normalization.

## Route Structure

All proxied FHIR requests follow this URL pattern:

```
{BASE_URL}/proxy-smart-backend/{server_name}/{fhir_version}/{resource_path}
```

For example:
```
https://api.proxy-smart.com/proxy-smart-backend/hapi-fhir/R4/Patient/123
```

| Segment | Description |
|---|---|
| `proxy-smart-backend` | Fixed prefix (derived from the backend package name) |
| `server_name` | Identifier of a registered FHIR server (see [FHIR and DICOM Servers](admin/fhir-servers)) |
| `fhir_version` | FHIR version: `R4`, `R5` and so on (configured via `FHIR_SUPPORTED_VERSIONS`) |
| `resource_path` | Standard FHIR path: `Patient/123`, `Observation?patient=123`, etc. |

## Request Pipeline

Every proxied request passes through a seven-stage pipeline:

### 1. Authentication

#### Access posture

Each enforcement stage below runs in one mode: `enforce`, `audit-only` (logs what `enforce` would refuse, then allows it) or `disabled`. The intended mode of every stage is declared once, in [`backend/src/lib/access-posture.json`](../backend/src/lib/access-posture.json). Changing the posture of every deployment is an edit to that file.

Two layers can override it for one deployment:

- **Saved admin settings** (`/admin/consent/config`, `/admin/smart-access-control/config`), stored as realm attributes. Only the fields that differ from the defaults are saved, so a saved exemption does not pin the mode.
- **Environment variables** (`CONSENT_MODE`, `SCOPE_ENFORCEMENT_MODE`, `ROLE_BASED_FILTERING_MODE`, `FHIR_AUDIENCE_ENFORCEMENT`), for a self-hosted deployment that needs a different default.

The deployments of this repository set no environment variable for these. The enforcement probe (`.github/scripts/consent-enforcement-probe.mjs`) reads the same file and fails when a deployment enforces less than it declares.

All requests (except `GET /metadata`) require a valid Bearer token. The token is validated against Keycloak's JWKS endpoint. If validation fails, the proxy returns `401`.

#### Audience binding

SMART App Launch: "The resource server also validates that the `aud` parameter associated with the authorization matches the resource server's own FHIR endpoint." The proxy forwards the `aud` (or `resource`) of an authorize request to Keycloak as an RFC 8707 resource indicator, so a token obtained through the proxy carries the FHIR base it was authorized for in its `aud` claim. A token is bound to the server it reaches (`/{server}/{version}`, paging links at the server base included) when its `aud` holds:

- that server's FHIR base: the route base, its RFC 8707 resource URL (`{BASE_URL}/proxy-smart-backend/{identifier}/{fhirVersion}`) or the upstream server's own base, matched exactly apart from a trailing slash, or
- the id of the Keycloak resource client whose `resource_url` is that base (what an RFC 8693 exchange for it carries), provided no other resource server is in `aud`. The realm export's `fhir-resource-server` holds the first server's base; every other registered server gets its own client, `fhir-resource-server-{identifier}`, created when the server is added and at startup, corrected when its base changes and deleted with the server. A token the resource indicator was never applied to holds every resource client of the `resource-indicators` scope, so it is bound to none of them.

A token authorized for another FHIR server, or issued to another client of the realm (`aud: account`, the admin UI, an MCP resource URL), is not bound. The `fhirAudience` mode of the [access posture](#access-posture), or `FHIR_AUDIENCE_ENFORCEMENT`, decides what happens to it:

| Mode | Behavior |
|---|---|
| `enforce` | `401` with `WWW-Authenticate: Bearer error="invalid_token"` and the reason |
| `audit-only` | admitted; the log line `FHIR access token is not bound to this server` names the server, `aud`, `azp` and why `enforce` would refuse the token |
| `disabled` | `aud` is not looked at |

Tokens of clients that bypass the proxy's authorize endpoint carry `aud: account` and are refused under `enforce`; `audit-only` shows which clients those are. `JWT_AUDIENCE_ENFORCEMENT` is unrelated: it governs the admin and MCP call sites.

### 2. Operation Policy

Some requests are refused whatever the token's scopes say, and regardless of `SCOPE_ENFORCEMENT_MODE`: no SMART grant covers them.

| Request | Result |
|---|---|
| Server administration operations: `$expunge`, `$reindex`, `$reindex-terminology`, `$perform-reindexing-pass`, `$mark-all-resources-for-reindexing`, `$get-resource-counts`, `$trigger-subscription`, the HAPI merge and replace-references operations, and code system uploads | `403` |
| `$export` and `$export-poll-status` without a `system/` scope | `403`. Bulk Data export is for SMART Backend Services. |
| `DELETE` with `_expunge` or `_cascade` | `403` |

Purging data is still possible for the one case a patient is entitled to it: see [Record Erasure](#record-erasure).

### 3. Client Server Access

A SMART app registered with a server restriction (`serverAccessType` and `allowedServerIds` in the admin API, stored as the `server_access_type` and `allowed_server_ids` client attributes) is held to it on every FHIR request its tokens make, identified by the token's `azp` (else `client_id`). This covers single requests and every entry of a batch or transaction.

| `serverAccessType` | The request is admitted when |
|---|---|
| `all-servers`, or not set and no `allowedServerIds` | always |
| `selected-servers`, or not set with `allowedServerIds` | the server's identifier is in `allowedServerIds` (an empty list admits nothing) |
| `user-person-servers` | the token's user has a Person on this server (the `fhir_persons` user attribute); a service account has none |

A refusal is `403 server_not_permitted`. A restriction an administrator configured is not a mode: it holds whatever `SCOPE_ENFORCEMENT_MODE` says. The client configuration is read through the client config cache (five minutes, cleared when the app is edited on that node). If Keycloak cannot be asked, the request is refused with `503` rather than admitted unchecked.

### 4. Consent & IAL Enforcement

When consent enforcement is enabled (`CONSENT_MODE=enforce`), the proxy checks whether the token holder has consent to access the requested resource.

This means the FHIR `Consent` resource throughout -- the patient's standing decision about who may reach their data. It is unrelated to the OAuth consent screen (Keycloak's `consentRequired` on a client), where a user approves the scopes an app asked for. That grants access to nobody's record.

The rule: **a patient's data may be reached by someone else only if the patient consented to that someone.**

- The consent service evaluates the request against FHIR Consent resources
- Identity Assurance Level (IAL) checks verify the trust level of the Person→Patient link
- If consent is denied, the proxy returns `403` with details:
  - `consent_denied` -- no active consent for this access
  - `ial_verification_failed` -- identity assurance level insufficient

Consent enforcement has three modes; the default is the [access posture](#access-posture):

| Mode | Behavior |
|---|---|
| `disabled` | No consent checks |
| `audit-only` | Checks consent and logs decisions, but never blocks requests |
| `enforce` | Blocks requests without valid consent |

#### Consent changes

Consent decisions and record custody are cached per node for `CONSENT_CACHE_TTL`. A write that touches a `Consent` through the proxy (create, update, patch, delete, or a transaction entry doing one of these) clears them on the node that forwarded it as soon as the FHIR server answers, so the next request on that node is decided on the new Consent. The node also records the change in the shared Postgres, and every other node clears its cache on its next shared-state sync (`SHARED_SYNC_INTERVAL_MS`, 5 seconds). A new Consent clears only its patient's decisions; any other Consent write clears them all, since the patient the Consent named before is not known. The consent webhook and `POST /admin/consent/cache/invalidate` go through the same path. A Consent changed at the FHIR server directly, bypassing the proxy, takes effect within `CONSENT_CACHE_TTL`, or at once when the webhook reports it.

Every access-control search the proxy sends upstream (consents, record custody, stored-resource checks) carries `Cache-Control: no-cache`, so a FHIR server that reuses cached search results, as HAPI FHIR does by default, cannot answer from results it cached before the change.

#### Whose consent is evaluated

The patient the **token** is about, resolved in this order: a `patient` claim, then the launch context captured at token exchange, then `fhirUser` when it names a `Patient`. The requested URL is a last resort only, used when the token identifies no patient at all.

The URL never outranks the token. Judging the URL's patient would check a token for one patient against another patient's consent.

A token that is not confined to one patient (it carries `user/`, `system/` or `agent/` scopes) is also checked against the records it receives. Every record in a read's answer belongs to a patient, and the proxy evaluates that patient's consent for the requester: a Bundle keeps only the entries of patients who consented, and a single record of a patient who did not is refused with `403 consent_denied`. Records R4 leaves out of the Patient compartment although they are tied to a patient (`Task.for`, `Device.patient`, `Contract.subject`, `GuidanceResponse.subject`, the second table in [Role-Based Data Isolation](#6-role-based-data-isolation)) are decided the same way, by the patient they link to. A `Task` that names the requester as its `requester` or `owner` stays readable to them without the patient's consent: it is their own work item. The patient's own records, exempt clients and exempt resource types are left alone, and `audit-only` only logs what would be taken out. A transaction cannot be screened this way, so its reads are refused for such a token; send them in a batch.

Writes by such a token are held to the same rule. A create, update, patch or delete lands in the chart of every patient its body names and of the patient the record it replaces held, read from the server before the write; each of them must have consented to the requester, or the write is refused with `403 consent_denied` before it reaches the server. That covers writing or editing a `Consent`, so a requester cannot grant themselves access. When the stored record cannot be read, the write is refused with `502`. The exceptions are a service that [registers new patients](#registering-new-patients), and the [consent app](#the-consent-app) filing or withdrawing its own access request: a `Task` coded `http://proxy-smart.dev/task-type|access-request` that names the practitioner as `requester`, both as sent and, for an update, as stored.

Because the answer is what gets checked, a read for such a token must return records that still name their patient, as FHIR JSON. While consent is enforced on a patient-compartment type:

- `_summary=count` and `_summary=text` are refused with `403` and an OperationOutcome, since neither answer names the patient.
- `_elements` gets the elements that name the patient added to it (for example `subject` on Observation). Combined with `_include` or `_revinclude`, on an operation, or in a `POST _search` form body, it is refused instead.
- An answer that is not JSON (for example `_format=xml`) is refused with `406 not-supported`.
- An operation on one record (such as `$diff`, `$meta`, `$meta-add` or `$everything` on an Encounter) is decided before it runs: the proxy reads the record and needs the consent of every patient it belongs to, or answers `403 consent_denied`. A `GET` of `$everything` only reads, so it is sent to the server while that is being decided and its answer is held back until every consent is there. `$diff`, `$meta`, `$meta-add` and `$meta-delete` at the server base or on a type answer outside a Bundle of records, so they are refused with `403 consent_denied`.
- A searchset's `total` is removed when records were taken out of the page or further pages are still to come, since it would count records the caller does not get.

`audit-only` logs each of these and changes nothing.

#### Registering new patients

A backend service that signs patients up writes the first Consent itself, so no consent can allow that write yet. An administrator turns on `registersPatients` for that [app](admin/smart-apps.md#client-configuration). Creating the `Person` and the `Patient` needs no consent, since neither names an existing patient. The setting then allows two more writes, and only while the patient has no Consent on the server in any status:

- link the patient to their `Person` (`POST Person`, `PUT Person/{id}`)
- record a Consent (`POST Consent`)

It holds only when the service acts as itself, with its own service account; a user signed in through the same app gets nothing from it. Any Consent ends it, a withdrawn one included, so a service cannot reopen a record its patient closed. Each such write is in the patient's access log. When the patient's Consents cannot be read, the write is refused with `502`.

From the first Consent on, that Consent decides what the service may do. To let it keep working, for example to add a `Coverage`, name the organization it belongs to as a recipient, and make the service account a member of the matching Keycloak Organization (see [Which consents apply](#which-consents-apply)).

A service with this setting can link and record a consent for every patient who has none, so on a server that already holds such patients, give it only to a service you trust with their records. Prefer it to `CONSENT_EXEMPT_CLIENTS`, which lifts consent for every read and write of the client.

#### Which consents apply

Consents are read as FHIR R4. `provision.actor` is the **grantee** -- the recipient the consent names. An actor matches when its reference is exactly the requesting `fhirUser` on this server (for example `Practitioner/dr-123`, which is what the consent app writes when a patient approves an access request), or the Practitioner a `Person` fhirUser links to, when it is a `Device` or `Organization` reference whose id is the OAuth client id, or when its identifier value is the client id (for grants written against an app rather than a person).

An `Organization` actor on this server also names its practitioners. Membership comes from Keycloak: a user belongs to the Organization when they are a member of a Keycloak Organization whose `fhir_organization_id` attribute holds that Organization's id. It counts only when the requester's `fhirUser` is, or links through its `Person` to, a `Practitioner` or `PractitionerRole`; a patient who is also a member gains nothing, so one Keycloak Organization can hold both. A backend service counts as well: when its own service account is a member, the Organization names the service while it acts as itself. This is how the custodian named in a patient's onboarding consent covers the clinicians of that organization, for as long as the consent stands. Memberships are cached for a minute, and admin changes to members or organizations take effect at once.

A rule applies when its `period`, `class` (resource type), `action` and `actor` all match the request:

- A date-only or partial `period` bound covers its whole day, month or year. A bound that is not a valid FHIR date makes the Consent deny.
- `action` is matched by code, as the Consent IG's `ConsentReadActionVS`, `ConsentAddActionVS` and `ConsentChangeActionVS` define them. `access`, `use`, `disclose` and `correct` cover reads (including searches and operations). `collect` and `correct` cover adding a record (`POST`). Only `correct` covers changing or deleting one (`PUT`, `PATCH`, `DELETE`), with one exception: a grant to add also covers changing a record the requester added themselves, as the signed added-by Provenance the proxy keeps for every created record shows. That lets a viewer finish an upload it started. A rule without `action` covers all three.
- `class` is matched against the type of the records a request reads or writes: a compartment search such as `Patient/123/Observation` reads Observations. A read that can return several types (an operation such as `$everything`, or a search with `_include` or `_revinclude`) is settled record by record, each record by its own type, and its answer is screened accordingly. Any other request whose type cannot be determined is not granted by a rule limited by `class`, while a deny limited by `class` still applies to it.
- Nested `provision.provision` rules are exceptions to their parent.

#### The PCF shape

The Consent IG (`@proxy-smart/consent-fhir` 0.8.0 and later) builds on IHE ITI Privacy Consent on FHIR (PCF) 1.1.0 Intermediate. Its base rule states a `type`, the default decision for the Consent's scope, and its `actor` (role `IRCP`, information recipient) and `period` narrow that scope. PCF allows no `action` or `class` on the base rule, so a grant states them on its nested rules, the exceptions, together with their own `period`, `data`, `dataPeriod` and `purpose`. A grant to one recipient therefore reads as "deny this recipient, except what the nested permits allow":

```json
{
  "type": "deny",
  "actor": [{ "role": { "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ParticipationType", "code": "IRCP" }] }, "reference": { "reference": "Practitioner/dr-123" } }],
  "period": { "start": "2026-12-21", "end": "2027-12-21" },
  "provision": [{ "type": "permit", "action": [{ "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/consentaction", "code": "access" }] }], "class": [{ "system": "http://hl7.org/fhir/resource-types", "code": "Observation" }] }]
}
```

Such a base deny, scoped to its recipients and carrying exceptions, only bounds its own grant: what its exceptions do not permit, that Consent grants nothing, and it does not overrule another Consent's permit to the same recipient. A base deny with no exceptions is a refusal of its recipients, and a base deny with no actor, as in PCF's opt-out, refuses everyone; both overrule any permit. A nested deny overrules any permit too.

The Consent the proxy writes for each SMART Health Link share (`MaxHealthShareConsent`) takes this shape: a base deny to whoever holds the link, until it expires, and one nested permit for `access`, with `collect` when the link takes uploads and `class` `ImagingStudy` when it shares one study. Its `organization` is the deployment as its branding identifies it (the brand identifier and name), its `sourceAttachment` is titled with the share's label, and its `policy.uri` is the `sharePolicyUri` consent setting (`CONSENT_SHARE_POLICY_URI`). Revocation finds it by its SHL session identifier in the patient's own record: a status other than `active`, or the Consent deleted after it was written, revokes the link, and a Consent in another patient's record is ignored.

The share is marked with category `https://proxy-smart.com/fhir/CodeSystem/consent-category#smart-health-link`, and only that coding (or the SHL session identifier) marks a share.

The proxy reads Consents in the PCF shape only. An active Consent that is not (an untyped base rule, `action` or `class` on the base rule, a base actor other than an information recipient, or an untyped exception) denies every request for its patient.

#### Supported provision elements

The elements of IHE Privacy Consent on FHIR (PCF) Intermediate that narrow a rule to some records are evaluated record by record:

- `dataPeriod` covers records authored inside it. A record is dated by the element its type uses for that, such as `Observation.issued` or `effective[x]`, `Condition.recordedDate` or `MedicationRequest.authoredOn`. A permit holds only for a record authored wholly inside the period; a deny reaches any record whose date overlaps it.
- `data` with meaning `instance` covers the record it references, `related` covers records that reference it, and `authoredby` covers records whose signed added-by Provenance names it as the one who added them.

A Consent narrowed this way cannot be settled before the answer is known. A read goes upstream and its answer is screened record by record, whatever the token's scopes, as described above for broad tokens. Further pages of the same search are screened the same way. A write that only such a rule would permit is refused.

A permit is honoured only as far as the proxy can tell it applies, so these cases grant nothing while a deny in their place still applies:

- `purpose`. The proxy has no purpose of use for a request yet, so a purpose-limited permit grants nothing.
- `securityLabel` and `code` (PCF Advanced). Data is not labelled for them, so a permit limited by either grants nothing.
- A record whose type has no authoring date, or whose date is missing or unreadable, under a `dataPeriod`.
- `data` with meaning `dependents`, a reference to another server, or `authoredby` for a record without an added-by Provenance or one added by a `Person` sign-in.

A permit nested beneath a rule narrowed by `purpose`, `securityLabel` or `code` grants nothing either.

A permit needs an actor naming the requester somewhere on the path to it, so **a provision with no actor grants nothing.** An actor carrying only a `display` and no reference -- as an SHL mirror does -- likewise grants no FHIR access. A deny needs no actor: an actor-less deny applies to everyone.

Among a patient's Consents, any applicable deny wins over any permit, whatever their order, except a PCF base deny that only bounds its own grant (see [The PCF shape](#the-pcf-shape)). A Consent in a shape other than R4 (a list of provisions, a top-level `decision`, or R3 `except`), or an R4 Consent not in the PCF shape, denies.

#### Self-access

A patient reaching their own record is not a disclosure, so no Consent is required and the check is skipped. This is decided **per request**, by comparing the token's `fhirUser` to the patient the request is about -- not per client. A client serving both patients and practitioners is therefore skipped for the patient and still enforced for the practitioner, which `CONSENT_EXEMPT_CLIENTS` cannot express.

The proxy recognises the signed-in identity whether or not the app requested the `fhirUser` scope: a token without the claim is compared using the identity the proxy recorded when it issued the token, and the app still receives `fhirUser` only when it was granted.

Self-access answers only *whether the patient consented*. It does not decide *which* record may be read -- see Role-Based Data Isolation below, which must be enforcing for that.

#### The consent app

The client set as the consent app (`appClientId` in `/admin/consent/config`) is where a practitioner finds a patient and asks them for access, and where patients grant it. Every read and write it makes for a practitioner needs the patient's consent like any other client's, with one exception: it can look a patient up to file the request.

A lookup names one patient. It is either an exact `identifier`, such as the MRN, or a name (`name`, `family` or `given`, optionally `:exact`) together with an exact `birthdate` (`1995-01-01` or `eq1995-01-01`). For a patient who has not consented, the consent app then gets only `id`, `name`, `birthDate`, `gender` and the identifiers typed `MR` (v2-0203), with a `SUBSETTED` tag in `meta.tag`, as FHIR marks a resource cut down by `_elements`. Everything else is left out: address, telecom, photo, contact, other identifiers, extensions, narrative, links and the patient's practitioners and organization. The same holds for searches, for reads by id, for every node and for the consent app's own patient picker (`/auth/patient-search`, which also accepts `birthdate`).

- A search that is not a lookup, such as browsing, a partial name, a date range or `_id`, lists only the patients who have consented and the practitioner's own record.
- A lookup that matches more than 10 patients who have not consented lists none of them. The answer holds an `OperationOutcome` entry (`search.mode` `outcome`, issue code `too-costly`) asking for closer details, without saying how many matched.
- Reading `Patient/<id>` of a patient who has not consented is answered, trimmed, only once the practitioner filed an access request for that patient (a `Task` coded `http://proxy-smart.dev/task-type|access-request` naming them as requester). Before that it is refused with `403`.
- `_elements` and `_summary` cannot widen the trimmed record, `_summary=count` is refused, and searches that could test the chart behind those details (`_has`, `_filter`, `_query`, `_list`) are refused with `403`.

Patients who have consented, and the practitioner's own record, come back whole. Each trimmed `Patient` record is recorded as a permit in the consent audit log. Access requests are `Task` resources linked to the patient: the consent app may file and withdraw its own without the patient's consent, the practitioner reads the ones they asked for, and a patient using the app reads and grants their own consents under [Self-access](#self-access).

Listing the consent app in `CONSENT_EXEMPT_CLIENTS` has no effect: it keeps to this rule, so a practitioner signed in to it cannot read a record the patient has not shared. Other exempt clients keep their exemption.

When the patient picker of another app may leave a patient out, it links to the consent app, so the practitioner can ask that patient for access.

#### Closed records

A Consent with a provision whose `actor` carries the role `http://terminology.hl7.org/CodeSystem/v3-ParticipationType#CST` (custodian, the Consent IG's `ConsentCustodianRoleVS`) is the consent a record is held on. PCF fixes the base rule's actor role to `IRCP`, so the custodian is named in a nested provision, for example `{ "type": "permit", "actor": [IRCP Organization/x], "provision": [{ "type": "permit", "actor": [CST Organization/x] }] }`. A custodian named only on the base rule does not count. When a patient has such Consents and none is `active` any more, they withdrew it, and the proxy treats the record as closed. A patient with no custodian Consent is not governed by this rule.

A closed record stays where it is, but:

| Caller | Closed record |
|---|---|
| The patient (`fhirUser` their Patient, or a Person linked to it) | May read, `DELETE` and `$erase`, except [what a clinician attested](#records-a-clinician-attested); may not create or update |
| Anyone with the patient in context (clinician launch, app) | Refused, reads included |
| A caller with no patient in context (practitioner user-level, backend service) | Writes landing in the record, by body or by the stored resource, are refused; reads are screened: entries of closed records leave a search Bundle, and a closed resource read on its own is refused |
| A share link (SHL) the patient made | Reads go on; uploads and attestation are refused |
| A DICOMweb store by the patient | Refused |

`Consent` itself stays reachable, so the record can be opened again by making a custodian Consent `active`. Refusals are `403` with `error: record_closed`; when the Consent lookup fails the proxy answers `502` rather than guessing. A transaction cannot hold a read that would need screening, so send such reads in a batch.

The answer is cached per patient for the consent cache TTL. See [Consent changes](#consent-changes) for what clears it. The rule follows `CONSENT_ENABLED` and `CONSENT_MODE`: `audit-only` logs what it would refuse.

### 5. SMART Scope Enforcement

When enabled (`SCOPE_ENFORCEMENT_MODE=enforce`), validates that the token's scopes grant permission for the requested operation.

- Supports SMART v1 format (`patient/Observation.read`) and v2 format (`patient/Observation.cruds`)
- A v2 suffix must be an in-order subset of `.cruds` (`.cu`, `.rs`, `.ds`). An out-of-order or repeated suffix (`.sr`, `.dus`, `.rr`) grants nothing, as the spec allows ("MAY be ignored"), and the admin API refuses to create such a scope
- Interactions map to permissions as the spec's table does: read, vread and instance history `r`; type-level and system-level history `s`; search (GET or `POST _search`) `s`; create `c`; update and patch `u`; delete and `$erase` `d`
- Wildcard scopes (`patient/*.read`) match any resource type
- A compartment search (`Patient/123/Observation`) is judged by the type it returns
- A search or history across all types at the server base (`GET [base]?_type=...`, `POST [base]/_search`, `GET [base]/_history`) needs an unconstrained wildcard search scope such as `system/*.rs`. A paging link (`GET [base]?_getpages=...`) is served only to the client and user that ran the search, on the same server, and its page gets the same screening as the first
- `_include` and `_revinclude` (also with `:iterate`) return resources of other types, so the token needs an unconstrained `r` or `s` scope for every type they return: the target type of `_include=Observation:performer:Practitioner`, the source type of `_revinclude=Provenance:target`. An include that does not name the type it returns (`_include=Observation:subject`, `_include=*`) is admitted only under an unconstrained wildcard read scope such as `patient/*.rs`; name the type to use it with granular scopes. `patient` and `medication` count as naming `Patient` and `Medication`, their only R4 target. Includes in the form body of a `POST _search` are checked as well
- `$everything`, `$summary`, `$document`, `$graphql` and `$export` return resources of every type, so they need an unconstrained wildcard read scope (`patient/*.rs`, `user/*.rs` or `system/*.rs`; `$export` only `system/*.rs`), whether sent as GET or POST
- Returns `403` if the requested operation exceeds granted scopes; `audit-only` logs each refusal and admits the request

#### Search-parameter constraints (SMART 2.0)

A scope may carry a query suffix that narrows it, e.g. `patient/Observation.rs?category=http://terminology.hl7.org/CodeSystem/observation-category|laboratory`. An unconstrained scope for the same type still grants full access; several constrained scopes grant the union of their constraints.

| Request under constrained scopes only | Result |
|---|---|
| Search | The constraint is added to the query (several constraints on one parameter as a FHIR OR). A search already asking for no more than one constraint allows is left alone |
| Search with `_include`, `_revinclude` or `_contained` | `403`: these return resources outside the constraint |
| Read by id | Checked upstream with `_id={id}` plus the constraint; `403` if it does not match, `502` if the check fails |
| Create | The body must satisfy the constraint |
| Update | The body must satisfy the constraint, and the stored resource too if it exists |
| Delete | The stored resource must satisfy the constraint |
| Patch, conditional writes (including `If-None-Exist`), cascading deletes (`X-Cascade`), history, operations | `403`: the result cannot be checked |

On a body, the proxy evaluates the token parameters `category`, `code`, `status`, `clinical-status`, `verification-status`, `intent`, `type`, `class`, `identifier`, `gender`, `priority` and `criticality`. A constraint on anything else, or with a modifier or chain, refuses the write. A read is refused when the upstream CapabilityStatement does not declare the constraint's parameter. `audit-only` logs these decisions without applying them.

### 6. Role-Based Data Isolation

When enabled (`ROLE_BASED_FILTERING_MODE=enforce`), confines a request to one patient's FHIR compartment. This is the only stage that decides **which** patient may be read or written; scope enforcement checks resource types, and consent checks who may receive data.

Three rules, in order:

**Someone signed in as a `RelatedPerson`** is confined to the patient that relation names, see [Acting for Someone Else](#acting-for-someone-else).

**A `patient/`-scoped grant is confined to one patient**, whoever the user is -- per SMART, "if the app has any patient-level scopes, they will be scoped to Patient 123". The patient is resolved the same way consent resolves it: `patient` claim, then the launch context captured at token exchange, then `fhirUser` when it names a `Patient`. A token holding `patient/` scopes with none of those resolving is refused, rather than widened to the whole server.

**A user who IS a patient** (`fhirUser: Patient/…`) sees only their own data.

Either way the compartment is the [FHIR R4 Patient CompartmentDefinition](https://hl7.org/fhir/R4/compartmentdefinition-patient.html), held as a typed table in `backend/src/lib/patient-compartment/definition.ts`. For each of its 66 resource types the table names the search parameter that narrows a search to one patient (`patient` where R4 defines it, otherwise the definition's own: `subject` for `AdverseEvent` and `SupplyRequest`, `member` for `Group`, `actor` for `Schedule`), the elements that parameter searches, and every reference element the definition lists. A second table there names the types R4 leaves out although a search parameter ties them to a patient (`Task`, `Device`, `GuidanceResponse`, `Contract`): reads of them are confined the same way, and writes stay refused. Other types (`Practitioner`, `Organization`, `Medication`, terminology, ...) are not narrowed; their answers are checked, see [Answers](#answers). It is applied as:

| Request | Result |
|---|---|
| `GET Patient?…` | `_id={ownId}` injected |
| `GET Patient/{other}`, `GET Patient/{other}/Observation` | `403` |
| `GET Observation`, `GET Appointment`, ... (any compartment type) | the type's parameter injected, e.g. `patient=Patient/{ownId}`, `subject=Patient/{ownId}` for `AdverseEvent` |
| `GET Encounter/{id}/Observation` | narrowed by the target type's parameter |
| `GET Observation/{id}`, its `_history`, or an instance operation by any method | ownership verified upstream with `_id` and the type's parameter; `403` if the resource is not the patient's |
| `POST Observation/_search` | the parameter added to the URL, which the server combines with the form body |
| `GET [base]?_type=…`, `[base]/_history`, `POST [base]/_search`, operations at the base | `403`: they span every type and no parameter can confine them (`metadata` still answers) |
| `GET Observation/_history`, `Observation/$lastn`, `Patient/$everything` (type level, compartment types) | `403`, for the same reason |
| `GET Task/{id}`, `GET Device/{id}`, ... (linked types) | the answer is checked; a Device that names no patient is served |
| `GET Practitioner?_has:Encounter:…`, or `_has` inside a chain | `403` when it searches a type tied to a patient; `_has` directly on a narrowed search stays available |
| `POST Observation` | the body must be in the patient's compartment; `403` otherwise |
| `PUT Observation/{id}` | the stored resource (if any) and the new body must both be in the compartment |
| `PATCH Observation/{id}` | the stored resource must be in the compartment, and the patch may not touch the elements that decide it |
| `DELETE Observation/{id}` | the stored resource (if any) must be in the compartment |
| `POST Binary`, `PUT`/`PATCH`/`DELETE Binary/{id}`, `GET Binary/{id}` | judged by `Binary.securityContext`, see below |
| `GET Binary`, `POST Binary/_search`, `Binary/_history`, `Binary/{id}/_history`, Binary operations | `403`: R4 gives Binary no patient search parameter |

#### Answers

A query can only narrow the type it searches. Whatever else an answer holds is checked record by record before it is returned, on every page:

- a resource whose compartment elements name another patient is taken out of a Bundle, and a single one is refused with `403`
- an included resource whose patient reference cannot be resolved is taken out
- a resource that names no patient but refers to patient records (a `Provenance`, a `MessageHeader`) stays only beside a returned record it refers to
- everything else stays: `Practitioner`, `Organization`, `Schedule`, terminology

Where records of other types can come back (`_include`, `_revinclude`, or a type outside both tables), `_elements` and `_summary` are left out of the query so the check sees whole resources, a non-JSON answer is `406`, and the read is refused inside a transaction; send it alone or in a batch. `$graphql` is refused, and an operation on such a type may not name another patient.

#### Writes

Writes use the same table, so whatever a confined grant writes, its confined search finds again. A written resource must reference the patient through an element its search parameter covers (`Observation.subject`, `AllergyIntolerance.patient`, `Appointment.participant.actor`, ...), and may not reference any other patient through any element the definition lists (`Observation.performer`, `Communication.recipient`, ...), so a write never reaches into another patient's record. A `Patient` belongs to its own compartment by id only.

The stored resource is read upstream with `_id={id}` and judged by the same rule. Whatever cannot be evaluated is refused:

- a type outside the Patient compartment (`Practitioner`, `Organization`, ...), or a new `Patient`
- a body that is not JSON, or a reference that does not resolve to `Type/id` on this server (`urn:uuid:`, `#contained`, conditional references, other servers)
- conditional create (`If-None-Exist`), conditional update, patch and delete, and cascading deletes (`_cascade`, `X-Cascade`)
- a JSON Patch or FHIRPath Patch operation on `id` or a compartment element, or one whose path is not a plain element path
- `502` when the stored resource cannot be read upstream

#### Binary

R4 leaves `Binary` out of the CompartmentDefinition and says instead that access to a Binary follows the resource its `securityContext` references. A confined grant treats that reference as the Binary's compartment link, so it may create, update, patch, delete or read a Binary only when the Binary's `securityContext` references the grant's own patient (`Patient/{ownId}`, relative or under this server's base). A missing `securityContext`, one that references another patient or any other resource type, and a raw-bytes body (`Content-Type: image/png`, `model/gltf-binary`, ...) are refused, because raw bytes carry no `securityContext`. Upload the content as a JSON Binary instead:

```json
{ "resourceType": "Binary", "contentType": "model/gltf-binary", "securityContext": { "reference": "Patient/{ownId}" }, "data": "<base64>" }
```

A read by id fetches the stored Binary as JSON (`Binary?_id={id}`) and checks its `securityContext`, so the bytes can still be requested with `Accept: <contentType>`. A patch may not touch `securityContext`.

#### ImagingStudy

For every caller, practitioners and backend services included, an ImagingStudy that is created, updated or patched names only studies the caller can already find as ImagingStudies, or new studies no ImagingStudy names yet, because DICOMweb access follows those ImagingStudies. See [ImagingStudy writes](dicomweb-proxy.md#access-rules).

#### Modes

`enforce` applies everything above. `audit-only` evaluates the same decisions for a `patient/` grant and for a patient user alike, upstream ownership checks included, and changes nothing: a search it would narrow goes upstream as sent (logged as `Patient-compartment narrowing not applied (audit-only)` with the query `enforce` would send), and a read or write it would refuse is admitted (logged as `Read outside the patient compartment` or `Write outside the patient compartment` with `wouldDeny: true`). `disabled` checks nothing. The default is the [access posture](#access-posture).

#### Linked Patients (`Patient.link`)

SMART requires a server that supports linking Patient records through `Patient.link` to describe how authorization treats them. Here the compartment is the one patient the grant is confined to, by id. A Patient linked to it (`replaced-by`, `replaces`, `refer`, `seealso`), and the data filed under that other Patient, is **not** part of it: `GET Patient/{linked}` is refused, and the search narrowed with `patient=Patient/{ownId}` does not follow links. A merged record is reached only through the id the token's patient context names. The reasons:

- whether two records belong to the same person is the record holder's decision, and a link may be wrong, stale or one-sided; following it would let a grant reach a record the patient never chose
- the R4 CompartmentDefinition puts the *linking* Patient in the linked patient's compartment, not the reverse; a write is judged by id only, and widening reads across links would let either side of a link read the other
- the launch context names one patient; a client that needs a linked record asks for a launch with that patient

A Person resource (`Person.link`) is used only to resolve a Person `fhirUser` to its Patient on the server, never to widen the compartment. Because those links decide whom an account signs in as, a signed-in user may keep or remove them but not add one or raise its `assurance`; an administrator or a backend service does that. A new Person may name the user's own record.

A Person that links both a Patient and a Practitioner is filtered as the identity its token was issued for: the one picked at sign-in, or the one a patient-facing or clinician app resolves the Person to. Issued for the Practitioner, it is treated as a practitioner below; otherwise it is confined to its Patient, as when the token carries no issued identity.

A user with only `user/`-scoped access and a non-Patient `fhirUser` -- a practitioner -- is **not** compartment-filtered here. Their access is governed by consent instead.

> **Not yet implemented:** narrowing a practitioner to the patients assigned to them via `generalPractitioner`. There are no `generalPractitioner` links in the system yet and the proxy performs no such lookup, so nothing here bounds a practitioner to an assigned panel. Until it exists, **consent is the only thing limiting which patients a practitioner can reach** -- which makes actor matching (above) load-bearing rather than advisory.

### 7. Capability-Aware Normalization

The proxy fetches and caches each upstream server's `CapabilityStatement` to enable intelligent request handling.

#### Strict Mode (per-server opt-in)

When `strictCapabilities` is enabled on a FHIR server:

- **Interaction checks** -- rejects unsupported CRUD operations with `405`
- **History checks** -- rejects `_history` requests if the server doesn't declare history support
- **Operation checks** -- rejects `$operation` calls not declared in the CapabilityStatement
- **PATCH format checks** -- rejects PATCH with unsupported content types with `415`

#### Search Parameter Normalization (always active)

Regardless of strict mode, the proxy strips search parameters and `_include`/`_revinclude` values not declared by the upstream server. This prevents `400` errors from servers that reject unknown parameters. A parameter counts as declared when the resource lists it under `searchParam` or names it in its own `searchInclude` (`Condition:patient`), the only place Amazon HealthLake declares `patient` for many types. Stripped parameters are listed in the `x-proxy-stripped-params` response header.

A parameter that access control added (the patient compartment, tenant tag or a scope constraint) is never stripped: if the upstream server does not declare it, the request is refused with `403` instead of being widened.

The client's own `patient` or `subject` filter is not stripped either on types that hold patients' records: without it the search would answer with other patients' records, so it is refused with `400`.

## Batch and Transaction Bundles

`POST [base]` with a `Bundle` of type `batch` or `transaction` is authorised entry by entry, because every stage above keys off a request path. The body must be JSON, hold at most `FHIR_BUNDLE_MAX_ENTRIES` entries, and give each entry `request.method` and a `request.url` that is relative or absolute against this proxy's base for the server.

- **batch**: each entry runs through the whole pipeline as if it were its own request, and is sent upstream as one. The answer is a `batch-response` Bundle with each entry's `response.status`, `location`, `etag` and `lastModified`; a refused or invalid entry carries an `OperationOutcome` and the other entries still run.
- **transaction**: atomic, so it is never split. Every entry gets the operation policy, consent, tenant, scope (with constraints) and patient-compartment decisions, so a write entry is confined like a single write. If any is refused, the whole transaction is refused with an `OperationOutcome` whose `expression` names the entry. A search that the compartment, tenant or a scope constraint would have to narrow is admitted only when that narrowing is already in its query, because a transaction cannot be rewritten. An admitted transaction is forwarded upstream unchanged. `$erase` and `$authored` cannot be part of a transaction.

## Acting for Someone Else

A relative or caregiver reaches a patient's record through a `RelatedPerson`: it names the patient, and the caregiver's `Person` links to it. One account can hold several, next to the person's own `Patient`.

- **At sign-in** the [Patient Picker](apps/patient-picker) asks whose record to open, naming each patient. An app whose `allowedFhirUserTypes` is set without `RelatedPerson` is never offered these choices. The token response then carries `fhirUser: RelatedPerson/…` and the patient the relation names
- **On every request** the relation is read from the FHIR server and must be `active` (or not say), within its `period`, and name a patient on the same server, the one the sign-in was for. Otherwise the answer is `403`, or `502` when it could not be read. A relation that was read is reused for up to 60 seconds, so ending one takes effect within that time
- **Consent still decides.** The relation alone opens nothing while consent is enforced, and a `patient/` token issued without opening a record is refused: the patient's Consent names the relative as its recipient (`RelatedPerson/…`), for the kinds of records it permits. The caregiver's own record is out of reach until they sign in as themself
- **Only the patient decides who has access.** Writes to `Consent`, `Person` and `RelatedPerson` are refused, and so are creating share links and reading the access log
- **What they add** is recorded under the `RelatedPerson` (see [Who Added a Record](#who-added-a-record)), and both they and the patient may [erase](#record-erasure) it. Records a clinician attested are protected from them as from the patient

With [IAL checks](environment-variables#identity-assurance-level-ial) enabled, a `Person` must link to the patient itself, so acting through a `RelatedPerson` is refused.

A patient can set this up themself by [inviting someone](patient-api.md#record-invitations) from the consent app.

To end access, withdraw the Consent and set `RelatedPerson.active` to `false` or close its `period`.

## Who Added a Record

Whenever a signed-in user (a token with `fhirUser`) creates a record through the proxy, by `POST`, by a `PUT` that creates, or inside a batch or transaction, the proxy writes a Provenance recording it, conforming to the `AddedByProvenance` profile of the Consent IG (`@proxy-smart/consent-fhir`):

- `target`: the record at the version it was created as (`Condition/123/_history/1`), plus the Patient whose chart it belongs to, so a patient-scoped `Provenance` search finds it
- `agent`: the user as `enterer`; `activity`: `CREATE`; `policy`: `https://proxy-smart.com/fhir/policy/added-by`. R4 lets no Provenance agent reference a Person, so a Person sign-in is named by the Patient it acts as, the Practitioner for a clinician sign-in, or the RelatedPerson when acting for someone else, and by its fhirUser identifier (`https://proxy-smart.com/fhir/sid/fhir-user`) when it links neither. The signature still names the Person
- `signature`: a JWS (`application/jose`) signed with the proxy signing key, whose claims bind the user (`sub`), and the identity a Person signed in as (`as`), to that creation (`tgt`)

Provenance and AuditEvent are not tracked this way, and neither are writes by backend services with no user behind them. Each Provenance is validated against the profile before it is written. A failure to write it is logged and the create still stands. Only the signature counts as proof: a client can write a Provenance with the same policy, but not one the proxy's key verifies.

## Record Erasure

`POST [base]/[type]/[id]/$erase` permanently removes one record a patient or caregiver added, together with its history. The proxy answers it rather than forwarding it, and the upstream server must support `$expunge`.

| Record | Who may erase it here |
|---|---|
| Entered or imported by a patient, on their own chart | That patient |
| Added by a caregiver, relative or other patient to someone else's chart | The one who added it, and the patient whose chart it is |
| Added or attested by a clinician | Nobody: the organization that holds the record decides |

This covers what the proxy can decide on its own. A patient's legal right to erasure reaches further and is addressed to the organization holding the record, which weighs it against its duty to keep medical records.

It runs after consent, tenant and scope checks, and the scope check treats it as a delete, so the token needs `d` (or `write`) on the resource type. The proxy then refuses with an `OperationOutcome` unless all of these hold:

| Check | Refusal |
|---|---|
| The user is a member (`fhirUser: Patient/…` or `Person/…`); clinicians mark records `entered-in-error` instead | `403` |
| The record is not a Patient, Person, Consent, Provenance or AuditEvent | `422` |
| A Provenance signed by this proxy names the user, or for a Person their own Patient, as having added the record at the version it was created as. On the member's own chart it may also name another Patient, a RelatedPerson, or a Person signed in as a Patient, as long as every version of the record is on that chart. Where `FHIR_ERASE_UNSIGNED_OWN_RECORDS` is `true`, a record with no added-by Provenance at all, such as one written before the proxy could sign authorship for a Person, qualifies instead when the version it was created as is on the member's own chart and names no author (asserter, recorder, performer and the rest below) other than the member. The next check still keeps whatever a clinician attested | `403` |
| No version is marked verified, by `verificationStatus` or a `meta.tag` with the code `confirmed` or `verified`, and no version names a Practitioner, PractitionerRole or Organization as asserter, recorder, performer, requester, information source, author, attester or verifier. A record a member added already marked verified, as an import can be, counts as verified only once the mark was taken off and set again | `409` |
| No Provenance about the record has such an agent | `409` |
| Nothing but Provenance references the record | `409`, naming the referencing resources |
| The upstream server advertises `$expunge` | `501` |

A record a clinician attested stays: mark it `entered-in-error` instead, which keeps the original recognisable as medical record law requires. A consent is withdrawn rather than erased, so the record of what was agreed stays.

When the checks pass, a Provenance about this record alone, or about it and its chart's Patient, is deleted; one about several records loses only this target; both are expunged. Then the record is deleted and expunged, including earlier versions. The proxy logs the erasure (reference and member, no content) and answers `200`.

## Records a Clinician Attested

A record is attested when a clinician or organization is named on it or in a Provenance about it, or when it is marked verified, by the same rules as for [erasure](#record-erasure). On a record a member added, a clinician it already named at that time does not count, so members keep control of their own entries.

A patient, relative or caregiver cannot delete an attested record, nor change it by `PATCH`, `$meta-add` or `$meta-delete`. A `PUT` is admitted in two cases, so that an app can let a patient propose a correction:

- The edit is not marked verified, names the same people and carries the record as it stood before, as JSON, in the extension `http://proxy-smart.com/fhir/StructureDefinition/original-snapshot`. A clinician then approves it
- It restores exactly the record that extension holds

Provenance and AuditEvent resources that name a clinician, and every added-by Provenance, cannot be changed or deleted by them either. A change or delete without an id is refused, since there is no record to check. Clinicians and backend services are not affected, and the user who added a record may still [mark it entered-in-error](#author-access).

The rule leaves out resources patients share with their care team: Patient, Person, RelatedPerson, Consent, Task, Appointment, AppointmentResponse, Communication, CommunicationRequest and Basic.

A refusal is `403` with `error: record_attested`, or `502` when the record's history or Provenance cannot be read. The check follows `ROLE_BASED_FILTERING_MODE`: `audit-only` logs what it would refuse.

## Author Access

The user who added a record keeps two rights over it that do not depend on the patient's consent: correcting it, and taking a copy of it. Both follow the signed added-by Provenance, so they hold after the patient withdraws a share or closes the record, and for a clinician whose Practitioner is no longer linked.

**Marking a record entered-in-error.** A `PUT` by the user who added the record is admitted without a consent or custody check when it only marks the record `entered-in-error`, through `status` or `verificationStatus`. Notes may be appended to say why. Any other change, a new security label included, goes through consent as usual. Scope, tenant and compartment checks still apply. The decision goes into the patient's access log.

**`GET [base]/$authored`.** The proxy answers it rather than forwarding it. It returns a `collection` Bundle with every record the signed-in user added, at the version they added it, each followed by the Provenance the proxy signed for it. A Provenance naming the user counts only if its signature does; records since erased are left out. It is limited to the first 2000 records, which an `OperationOutcome` entry flags. The token needs an unconstrained wildcard read scope (`user/*.rs`, `patient/*.rs` or `system/*.rs`), since the answer holds every type. Each patient whose chart the answer draws on sees the export in their access log. `$authored` cannot be part of a transaction.

## URL Rewriting

Response bodies are rewritten so that all FHIR resource URLs point back through the proxy rather than directly at the upstream server. This ensures clients always route through the proxy's access control pipeline.

## mTLS Support

The proxy can present a client certificate to its upstreams over `https`, so a FHIR server or PACS that requires mutual TLS accepts only the proxy. Every upstream call carries it: proxied requests, `/metadata`, consent and Person lookups, SMART Health Links, the patient picker and DICOMweb.

- **Per server.** An admin uploads a client certificate for one FHIR server (see [FHIR and DICOM Servers](admin/fhir-servers)). It applies to every URL under that server's base.
- **Per deployment.** `UPSTREAM_MTLS_CERT_*`, `UPSTREAM_MTLS_KEY_*` and `UPSTREAM_MTLS_CA_*` give the proxy one identity and trust anchor for the hosts listed in `UPSTREAM_MTLS_HOSTS`. Use it when the platform issues the certificates, as for servers that only listen behind an mTLS sidecar. A per-server certificate takes precedence. See [Environment Variables](environment-variables#tls).

Upstream bodies, binary ones included, stream through unchanged in both cases.

## Upstream Authentication

By default the proxy forwards the caller's access token to the upstream server. Some upstreams accept only their own credentials instead. An extension (see [`@proxy-smart/extension-api`](packages)) can register an upstream authentication for those, and an admin assigns it to a FHIR server through the server's `upstreamAuth` setting (see [FHIR Servers](admin/fhir-servers#server-settings)).

For a server with `upstreamAuth` set:

- **The caller's token is never forwarded.** The proxy authorizes the request as usual (scopes, consent, role isolation), removes the `Authorization` header, keeps only FHIR, content negotiation and tracing headers, and hands the request to the extension, which returns the headers to send. The proxy is then the only place the caller's scopes are enforced.
- **Every upstream call goes through it**: proxied requests, `/metadata` and the SMART configuration, consent, custody and Person lookups, and the proxy's own service-account lookups. The extension sees the URL, method, headers and the exact body bytes, after every other header is set.
- **Who the request is for.** When a request carries the caller's own token, the extension is told the caller's `sub`, client, tenant realm and granted scopes, never the token itself, so it can narrow the credentials it uses to what the token allows. The proxy's own lookups carry no caller.
- **Fail closed.** If the named upstream authentication is not registered (the extension is not loaded), the proxy sends nothing to the server and answers `503`. An extension that fails to authenticate a request stops it too, and redirects from the server are not followed.

Per-server mTLS applies on top.

## Upstream Replicas

When a FHIR or DICOMweb server's hostname resolves to several private addresses, as with service discovery in front of several replicas, the proxy spreads its requests over them. Each request goes to the replica with the fewest open requests, and to another one if a replica refuses the connection. The addresses are looked up again every five seconds while requests come in, so added and removed replicas are picked up without a restart. A request never waits for that lookup: until the addresses are known, it is sent to the hostname as usual. TLS still verifies the certificate against the hostname.

A hostname with a single address or with public addresses is called as usual, and so is every upstream when an `HTTP_PROXY` or `HTTPS_PROXY` is set.

## SMART Configuration

Each FHIR server exposes a `/.well-known/smart-configuration` endpoint through the proxy, dynamically generated from Keycloak's OIDC configuration and cached for performance.

## Monitoring

All proxied requests are tracked with metrics including server name, HTTP method, resource type, status code, response time, and client ID. These metrics are served under `/admin/monitoring/fhir-proxy`; see [Monitoring](admin/monitoring#fhir-proxy-monitoring).

## Environment Variables

The variables of this pipeline are listed, with their defaults, under [FHIR](environment-variables#fhir), [Access Control](environment-variables#access-control), [Consent Enforcement](environment-variables#consent-enforcement) and [Identity Assurance Level (IAL)](environment-variables#identity-assurance-level-ial).
