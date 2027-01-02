# Patient API

The Patient API provides SMART-authenticated endpoints for patient-facing applications. They take a SMART access token rather than an admin token and are separate from the admin API. Most expect the patient's own token; the consent notification expects a practitioner's, and the share-link routes accept the opaque session token a link's manifest hands out.

## Base Path

All patient API endpoints are under `/api/`.

## SMART Health Links

Spec-compliant SHL creation and manifest serving, for sharing a record by QR code. See the [SHL specification](https://build.fhir.org/ig/HL7/smart-health-cards-and-links/links-specification.html).

| Route | Caller | Purpose |
|-------|--------|---------|
| `POST /api/shl/` | The patient's own token | Mint a link. `expiresInMinutes` defaults to 60 and is capped at 4320; a `studyInstanceUID` must belong to the patient's own record. |
| `POST /api/shl/{key}/{id}` | Anyone holding the link | The manifest. Returns the encrypted access document for the session. |
| `POST /api/shl/attest` | Session token | The recipient's name and drawn signature, required once before a write-enabled share accepts any write. It records attribution only, since a share link stays a bearer credential. |
| `/api/shl/fhir`, `/api/shl/fhir/*` | Session token | FHIR through the share, confined to the shared patient, including `_getpages` paging. |
| `/api/shl/dicomweb/*` | Session token | DICOMweb through the share; a write-enabled share also takes STOW-RS uploads once `attest` has been signed. |

Only the patient mints a link: the token's `fhirUser` must be the Patient, or a Person linked to it. A patient claim or launch context only says whose chart is open, so a practitioner or backend service with a patient in context gets `403`. The token must also grant, without constraints, everything the link hands on, because the share reads through a service account:

| The link shares | The token needs |
|---|---|
| The whole record | `patient/*.rs` (or `patient/*.read`) |
| One study (`studyInstanceUID`) | `patient/ImagingStudy.rs` and `patient/Patient.rs` |
| Uploads (`writeScope.dicom`) | additionally `patient/ImagingStudy.cu` (or `patient/*.write`) |

`user/` and `system/` scopes count the same way. The check follows the scope enforcement setting: `enforce` refuses with `403`, `audit-only` logs and mints, `disabled` skips it.

A link stands while its share Consent in the patient's own record does. Setting that Consent to any status but `active`, or deleting it once it was written, revokes the link; a Consent with the same identifier in another patient's record counts for nothing. Until the Consent is first written, the link stands.

No real token leaves the server. The manifest carries an opaque session token whose audience points back at `/api/shl/fhir`, so a recipient calls this proxy and the backend fetches from the FHIR server with a service account. Every manifest fetch re-derives what the link asserts (how long it is good for, and what the share covers) from the share as it stands now, so correcting the rule behind a share also corrects links already in circulation, and a revoked consent makes the session inert.

## Consent Notification

**`POST /api/consent/notify-access-request`**

Notifies a patient by email that a practitioner has requested access to their data. The caller's token must carry a `fhirUser` that is a `Practitioner` or `PractitionerRole`; any other caller gets `403`. The address is resolved from the identity provider rather than taken from the request, and the route answers `503` when the deployment has no email configured.

## Record Invitations

A patient invites a relative, friend or caregiver to their record with two resources of their own, written through the FHIR proxy:

- an active `RelatedPerson` that names the patient, what the person is to them, and the invited address as an `email` contact point
- an active `Consent` whose `provision.actor.reference` names that RelatedPerson and carries the same address as its `identifier`: system `urn:ietf:rfc:3986`, value `mailto:` and the address. This Consent decides what the person may see and do

| Route | Caller | Purpose |
|-------|--------|---------|
| `GET /api/record-invitations/` | The invited person | Invitations to the verified email address of their account, each with the patient's name and whether it was accepted |
| `POST /api/record-invitations/{relatedPersonId}/accept` | The invited person | Link the RelatedPerson to their account's `Person`. An account without a FHIR identity gets a `Person`; one tied directly to a `Patient` gets one that links to that Patient too, so it keeps its own record. `409` for one tied to a `Practitioner`, and for a patient's while [IAL checks](environment-variables#identity-assurance-level-ial) are enabled, as an administrator sets the level of that link |
| `POST /api/record-invitations/{relatedPersonId}/end` | The invited person | Decline, or stop later: the RelatedPerson becomes inactive |
| `GET /api/record-invitations/sent` | The patient | Whom they invited, and who accepted |
| `POST /api/record-invitations/{relatedPersonId}/notify` | The patient | Email the address in the Consent. The answer carries the link to pass on by hand, and `sent: false` without an email service. The link opens the consent app with `?invitation=` and the record's server as `&server=`, where it signs in with `openid fhirUser` alone, as the invited person may have no record of their own |

Only the deployment's [consent app](environment-variables.md) may call these routes; any other app gets `403`. So does a sign-in at any FHIR server but the deployment's first, the one its accounts belong to. The address counts only from the Consent, which nobody but the patient writes, and only while the identity provider marks the account's address as verified. One account holds an invitation at a time. After accepting, the person chooses the record at their next sign-in, see [Acting for Someone Else](fhir-proxy.md#acting-for-someone-else).

## Data Access Log

**`GET /api/consent/monitoring/access-log`**

Who read or was refused the patient's records, and when: the consent decisions the proxy made for that patient. Only the patient may read it: the token's `fhirUser` must be the Patient, or a Person linked to it, and the log is that patient's, never one named in the request. A `patient` claim or launch context alone does not qualify, since a practitioner's EHR launch carries one too, so a practitioner or a token without `fhirUser` gets `403`. Request the `fhirUser` scope.

Optional query parameters: `limit` (default 200, at most 1000), `decision` (`permit` or `deny`), `resourceType` and `since` (an ISO date). Each entry carries `id`, `timestamp`, `decision`, `clientId`, `username`, `resourceType`, `method` and `reason`. The log keeps the requester's user id only; `username` is looked up when the log is read. Administrators read any patient's full log at `/admin/monitoring/consent/patients/{patientId}/access-log`.

## Connected Apps

**`GET /api/connected-apps`** · **`DELETE /api/connected-apps?client_id=…`**

The apps the signed-in user connected themselves: clients named by a Client ID Metadata Document, dynamically registered clients, and the shared `mcp-client`. Apps an administrator registered are not listed. Each entry carries `clientId`, `name`, `host` (for a metadata-document client), `kind`, the `resources` and `scopes` the user approved, and `connectedAt`.

Disconnecting an app forgets every approval the user gave it, so its next sign-in asks again; drops its Keycloak consent and offline tokens; and refuses refresh tokens it was issued before the disconnect. Access tokens it already holds run until they expire.

The user comes from the token's `sub`, never from the request. Only an admin-registered app, such as a consent manager, may call these routes: a token issued to a connected app gets `403`, so one app can neither see nor cut off the others.
