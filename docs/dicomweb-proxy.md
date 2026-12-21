# DICOMweb Proxy

Proxy Smart includes a built-in DICOMweb proxy at `/dicomweb/*` that forwards QIDO-RS and WADO-RS requests to an upstream PACS (e.g. Orthanc) while enforcing SMART on FHIR authentication.

## Overview

The DICOMweb proxy enables SMART-authorized applications to query and retrieve medical imaging data without direct access to the PACS. Every request is authenticated via Bearer token, and all DICOM UIDs are validated before forwarding.

```
┌─────────────┐     Bearer token     ┌──────────────┐    upstream auth    ┌──────────┐
│  SMART App  │ ──────────────────── │  Proxy Smart │ ─────────────────── │   PACS   │
│  (browser)  │   GET /dicomweb/...  │  /dicomweb/* │  GET /dicom-web/.. │ (Orthanc)│
└─────────────┘                      └──────────────┘                     └──────────┘
```

## Configuration

| Environment Variable | Default | Description |
|---|---|---|
| `DICOMWEB_BASE_URL` | -- | DICOMweb root URL (e.g. `http://orthanc:8042/dicom-web`). Enables the proxy when set. |
| `DICOMWEB_WADO_ROOT` | same as base | Override the WADO-RS root URL |
| `DICOMWEB_QIDO_ROOT` | same as base | Override the QIDO-RS root URL |
| `DICOMWEB_UPSTREAM_AUTH` | -- | Authorization header for the upstream PACS (e.g. `Basic dXNlcjpwYXNz`) |
| `DICOMWEB_TIMEOUT_MS` | `30000` | Upstream request timeout in milliseconds |

## Endpoints

All endpoints require a valid SMART on FHIR Bearer token. DICOM UIDs are validated against the pattern `^[0-9.]+$`.

### QIDO-RS (Query)

| Method | Path | Description |
|---|---|---|
| GET | `/dicomweb/studies` | Search studies by PatientName, PatientID, StudyDate, etc. |
| GET | `/dicomweb/studies/{studyUID}/series` | Search series within a study |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances` | Search instances within a series |

Query parameters are passed through to the upstream PACS. Common QIDO-RS query keys include `PatientName`, `PatientID`, `StudyDate`, `Modality`, and `limit`/`offset`.

### WADO-RS (Retrieve)

| Method | Path | Description |
|---|---|---|
| GET | `/dicomweb/studies/{studyUID}` | Retrieve all instances of a study (multipart DICOM) |
| GET | `/dicomweb/studies/{studyUID}/metadata` | Study metadata (DICOM JSON) |
| GET | `/dicomweb/studies/{studyUID}/rendered` | Rendered (JPEG/PNG) study image |
| GET | `/dicomweb/studies/{studyUID}/thumbnail` | Study thumbnail |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}` | Retrieve a series (multipart DICOM) |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/metadata` | Series metadata (DICOM JSON) |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/rendered` | Rendered series image |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/thumbnail` | Series thumbnail |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances/{sopUID}` | Retrieve a single instance |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances/{sopUID}/metadata` | Instance metadata |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances/{sopUID}/rendered` | Rendered instance |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances/{sopUID}/thumbnail` | Instance thumbnail |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances/{sopUID}/frames/{frame}` | Retrieve specific frame(s) |
| GET | `/dicomweb/studies/{studyUID}/series/{seriesUID}/instances/{sopUID}/bulkdata/*` | Retrieve bulkdata by tag |

### Multiple DICOM servers

Every DICOM server configured in the admin UI is reachable under its own base, `/dicomweb/servers/{serverId}/...`, with the same QIDO-RS, WADO-RS and STOW-RS paths as above. The unscoped `/dicomweb/*` routes go to the default server.

Clients discover the servers without a token, the same way `/fhir-servers` works for FHIR:

| Method | Path | Description |
|---|---|---|
| GET | `/dicom-servers` | `{ totalServers, servers: [{ id, name, isDefault, dicomweb }] }`, where `dicomweb` is the proxied base for that server |
| GET | `/dicom-servers/{serverId}/status` | `{ id, reachable, message }`; `reachable` is `null` when no probe could run |

These routes are read-only and never return the upstream PACS address or its credentials. Managing servers stays under `/admin/dicom-servers`.

### Upload admission

Proxy Smart can let an external service decide whether a STOW-RS upload may be stored. Proxy Smart measures usage and enforces the answer; the service owns the limits. Set `DICOM_UPLOAD_ADMISSION_URL` to enable it. Without it, uploads are unlimited.

After a store is authorized, the proxy adds up the PACS bytes of the studies named by the ImagingStudies the caller added: the ones it signed an added-by Provenance for. These are measured fresh, not taken from the usage cache. It then POSTs:

```json
{ "subject": "f81d4fae", "fhirUser": "Patient/123", "clientId": "imaging-viewer", "usedBytes": 520093696, "incomingBytes": 8388608, "studyInstanceUid": null, "dicomServerId": "orthanc" }
```

`incomingBytes` is the request's `Content-Length`, or `null` for a chunked upload.

To give the service more to decide on, list token claims in `DICOM_UPLOAD_ADMISSION_CLAIMS` (comma-separated). The proxy adds a `claims` object with those claims, taken from the caller's token it already verified. A listed claim the token does not carry is left out. With nothing listed, which is the default, the body has no `claims`:

```json
{ "subject": "f81d4fae", "fhirUser": "Patient/123", "clientId": "imaging-viewer", "usedBytes": 520093696, "incomingBytes": 8388608, "studyInstanceUid": null, "dicomServerId": "orthanc", "claims": { "department": "radiology" } }
```

The service answers:

```json
{ "allow": true, "limitBytes": 1073741824 }
```

- `allow: false` is answered `413` before anything reaches the PACS.
- With `allow: true`, a `limitBytes` makes the proxy meter the body and cut it off with `413` once usage plus the streamed bytes passes it.
- `reason`, when given, is passed on to the client.

The `413` body:

```json
{ "error": "upload_limit_exceeded", "message": "...", "usedBytes": 520093696, "limitBytes": 524288000, "incomingBytes": 8388608, "reason": "..." }
```

The call carries `DICOM_UPLOAD_ADMISSION_SECRET` as a bearer token. A host listed in `UPSTREAM_MTLS_HOSTS` also gets the proxy's client certificate. The call times out after `DICOM_UPLOAD_ADMISSION_TIMEOUT_MS` (default 3000).

When the service cannot be asked (a timeout, an error status, or an answer without a boolean `allow`), `DICOM_UPLOAD_ADMISSION_ON_ERROR` decides what happens:
- `allow` (the default) stores the upload and logs a warning.
- `deny` answers `503`.

Some uploads are not checked at all; they are stored and logged as warnings:
- uploads with a system-scoped token;
- uploads by a caller without a `fhirUser`;
- uploads where usage cannot be measured: a PACS other than Orthanc, a study size the PACS will not report, or a failed lookup.

### Response Handling

- **DICOM JSON** responses (`metadata`, QIDO-RS) are returned as `application/dicom+json`
- **Binary** responses (WADO-RS retrieve, frames, bulkdata) stream the upstream response directly, preserving `Content-Type` and `Transfer-Encoding` headers
- **Rendered** responses return `image/jpeg` or `image/png`

## Development Setup

The development Docker Compose includes an Orthanc PACS:

```yaml
# docker-compose.development.yml
orthanc:
  image: jodogne/orthanc-plugins:1.12.8
  ports:
    - "8042:8042"   # DICOMweb + HTTP UI
    - "4242:4242"   # DICOM DIMSE
  environment:
    ORTHANC__DICOM_WEB__ENABLE: "true"
    ORTHANC__DICOM_WEB__ROOT: "/dicom-web/"
```

The backend connects via `DICOMWEB_BASE_URL=http://orthanc:8042/dicom-web`.

Upload test DICOM files via the Orthanc web UI at `http://localhost:8042` or using `storescu`:

```bash
storescu localhost 4242 path/to/dicom/files/
```

### Sample studies

`scripts/seed/fhir-seed-bundle.json` declares these ImagingStudies on `Endpoint/env-default`, and the beta deploy uploads their instances to its Orthanc:

| Patient | ImagingStudy | Modality | Series / instances | Instances from |
|---|---|---|---|---|
| Jonas Berger (`jonas-berger`) | `max-ct-chest` | CT | 1 / 1 | `scripts/seed/dicom/CTImage.dcm` |
| Sam Example (`sam-example`, MRN `SEXAMPLE01`) | `syn-sam-mr-brain-2025-v2` | MR | 2 / 42 | Connectathon dataset |
| Sam Example (`sam-example`) | `syn-sam-chest-pa-2025` | CR | 1 / 1 | Connectathon dataset |

`test-ct-chest-lidc` on `test-patient` is declared without instances.

Sam's studies, reports and orders come from the synthetic dataset of the SMART Imaging Access connectathon, under Apache-2.0 (see `scripts/seed/NOTICE`). Its instances are not committed. `backend/scripts/fetch-dicom-datasets.ts` downloads the archive pinned in `scripts/seed/dicom-datasets.json`, checks its SHA-256, checks that every instance carries the Study Instance UID, series and instance count its ImagingStudy declares, and stages them for `scripts/seed/seed-dicom.sh`. When the download fails it warns and stages nothing. In the development realm, `sam` signs in as `Patient/sam-example`.

To load all of them into the development Orthanc (set `ORTHANC_PASSWORD`, and `ORTHANC_USERNAME` when it is not `orthanc`, if Orthanc requires authentication):

```bash
bun backend/scripts/fetch-dicom-datasets.ts /tmp/dicom-seed
bash scripts/seed/seed-dicom.sh http://localhost:8042 /tmp/dicom-seed
bash scripts/seed/seed-dicom.sh http://localhost:8042
```

## SMART Imaging Access

The proxy follows [SMART Imaging Access](https://build.fhir.org/ig/argonautproject/smart-imaging/), an Argonaut draft (0.1.0) in which one SMART token covers clinical FHIR, ImagingStudy search and image retrieval.

**Discovery.** `.well-known/smart-configuration` of the first configured FHIR server lists `smart-imaging-access` while a DICOM server is configured and that FHIR server declares ImagingStudy search. Its ImagingStudies decide who reaches the images, so other FHIR servers do not list it. A capability list set with `SMART_CAPABILITIES` is published as written.

**Patients across endpoints.** Proxy Smart is the unified-endpoint topology: one FHIR base holds the ImagingStudies and fronts the PACS, so `patient_reference_base` defaults to that base and `associated_endpoints` need not list imaging servers. The token response's `authorization_details` names only the FHIR servers the token's `aud` is bound to, and a launch `patient` appears only on the entry for the server the authorization was requested for. Other servers are left out of a token with a launch patient, because an entry without `patient` would inherit the same logical id.

**Finding the images.** `GET {fhirBase}/ImagingStudy?patient=123&_include=ImagingStudy:endpoint` returns the studies with their Endpoints, and an ImagingStudy scope is enough for that include. An Endpoint with the address of a configured DICOM server carries the proxy's address for it instead, `/dicomweb/servers/{serverId}`, the one `/dicom-servers` lists. In a SMART Health Link it is the share's own route, `/api/shl/dicomweb`. Endpoints elsewhere keep their address, so list `dicom-wado-rs` Endpoints only for servers this proxy fronts.

**Permissions**

| Scope | Allows |
|---|---|
| `ImagingStudy.s` | ImagingStudy search and QIDO-RS |
| `ImagingStudy.r` | ImagingStudy read and WADO-RS retrieval |
| `ImagingStudy.rs`, `ImagingStudy.read`, covering wildcards | Both |

Constraints on a scope apply to retrieval too. Writing an Endpoint back stores the address the client sends.

## Authentication Flow

1. Client sends `GET /dicomweb/studies` with `Authorization: Bearer <smart_token>`
2. Proxy validates the SMART token (JWT signature, expiry, scopes)
3. Proxy authorizes the request through the caller's FHIR access: retrieval needs a scope that reads the study's ImagingStudy, a QIDO-RS search one that searches ImagingStudies, and a QIDO study search is narrowed to the studies the caller can find. Patient, user and system-level tokens are decided the same way, so a Backend Services client needs `system/ImagingStudy.rs` (or a covering wildcard such as `system/*.rs`) and stays within the access its registration allows. A system-level store needs an unconstrained grant to create ImagingStudies (for example `system/ImagingStudy.c` or `system/*.cruds`), and a store into an existing study needs read access to it.
4. Proxy builds the upstream PACS URL and forwards the request
5. If `DICOMWEB_UPSTREAM_AUTH` is configured, it's added as the `Authorization` header to the upstream request
6. The PACS response is streamed back to the client

## Production Deployment

In production, point `DICOMWEB_BASE_URL` to your PACS DICOMweb endpoint. The proxy supports any DICOMweb-compliant server (Orthanc, DCM4CHEE, Google Cloud Healthcare API, Azure DICOM, etc.).

```env
DICOMWEB_BASE_URL=https://pacs.hospital.org/dicom-web
DICOMWEB_UPSTREAM_AUTH=Bearer <service_token>
DICOMWEB_TIMEOUT_MS=60000
```
