# FHIR Servers

Configure upstream FHIR servers that the proxy routes requests to. Each registered server gets a proxy path at `/proxy-smart-backend/{server_name}/{fhir_version}/`.

## API Endpoints

Public discovery, readable without an admin token:

| Method | Path | Description |
|--------|------|-------------|
| GET | `/fhir-servers/` | List all registered FHIR servers |
| GET | `/fhir-servers/:server_id` | Get server details + proxy URLs |

Discovery leaves out a server's organizations and its upstream authentication; the admin routes carry them.

Admin routes, for admins and auditors:

<!-- generated:admin-routes /admin/fhir-servers -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/fhir-servers/` | List FHIR Servers (admin) |
| `POST` | `/admin/fhir-servers/` | Add New FHIR Server |
| `GET` | `/admin/fhir-servers/:server_id` | Get FHIR Server (admin) |
| `PUT` | `/admin/fhir-servers/:server_id` | Update FHIR Server |
| `DELETE` | `/admin/fhir-servers/:server_id` | Delete FHIR Server |
| `GET` | `/admin/fhir-servers/:server_id/mtls` | Get mTLS Configuration |
| `PUT` | `/admin/fhir-servers/:server_id/mtls` | Update mTLS Configuration |
| `POST` | `/admin/fhir-servers/:server_id/mtls/certificates` | Upload Certificate |
| `POST` | `/admin/fhir-servers/:server_id/refresh` | Refresh FHIR Server Metadata |
| `PATCH` | `/admin/fhir-servers/:server_id/settings` | Update FHIR Server Settings |
<!-- /generated:admin-routes -->

## mTLS Configuration

For servers that require mutual TLS (client certificates), the `/mtls` routes above read the configuration, enable or disable it, and upload the client certificate.

## Adding a Server

Fields:

- **Base URL** (required): upstream FHIR server endpoint (e.g., `http://hapi-fhir:8080/fhir`)
- **Name** (optional): what clients are told the server is called

On creation, the backend fetches the server's `CapabilityStatement` to discover its FHIR version and supported resources and operations. The `server_name` in proxy URLs is derived from the software name the server reports (e.g., `hapi-fhir-server`) and does not change when you rename the server. If an upstream from `FHIR_SERVER_BASE` is unreachable when the proxy starts, the server is listed under a name taken from its host until it answers; the first request for its usual `server_name` after that re-reads its metadata and puts it back under that name. A server whose settings were saved keeps the name they were saved under throughout.

Added servers and the settings saved on any server are kept in the admin config store (Postgres when `DATABASE_URL` is set), so every backend instance serves them and they survive a redeploy. Another instance picks up a change within a few seconds.

Adding, updating, refreshing or deleting a server also reconciles its RFC 8707 resource client, so a token can be requested with `resource=<the server's proxy FHIR base>` right away. The first server's base is held by the realm export's `fhir-resource-server`; each other server gets `fhir-resource-server-{server_name}`. `POST /admin/smart-config/reconcile-resource-indicators` repairs them.

## Public Name

The proxy serves each server's `CapabilityStatement` with `software.name` set to the deployment's brand name (`BRAND_NAME`) and `implementation.description` set to the server's public name, which is the name an admin gave it or `FHIR Server` without one. The same public name is used in the user-access brand bundle (`/branding.json`) and on the instance page. A metadata refresh keeps the name an admin chose.

## Proxy URL Structure

Once registered, the server is accessible through the proxy at:

```
/{backend-name}/{server_name}/{fhir_version}/{resource}
```

Example: `/proxy-smart-backend/hapi-fhir/R4/Patient/123`

All requests through the proxy pass through the authorization pipeline (token validation, scope enforcement, consent checks).

## Capabilities

The proxy caches each server's `CapabilityStatement` and reads it to normalize search parameters and, with `strictCapabilities`, to refuse what the server does not declare (see [Capability-Aware Normalization](../fhir-proxy.md#_7-capability-aware-normalization)). These routes read the cache and refresh it:

<!-- generated:admin-routes /admin/capabilities -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/capabilities/` | List All Server Capabilities |
| `GET` | `/admin/capabilities/:server_id` | Get Server Capabilities |
| `GET` | `/admin/capabilities/:server_id/:resource_type` | Get Resource Type Capabilities |
| `POST` | `/admin/capabilities/refresh` | Refresh Capabilities Cache |
<!-- /generated:admin-routes -->

## Server settings

`PATCH /admin/fhir-servers/:server_id/settings` changes one or more settings; the ones left out keep their value.

- **`strictCapabilities`**: the proxy rejects requests for resources or interactions not declared in the server's `CapabilityStatement`. Off by default.
- **`listedInBrandBundle`**: whether the public brand bundle at `/branding.json` lists the server. Patient-facing apps, the consent app among them, offer only listed servers. On by default; turn it off for internal or system servers. SMART App Launch leaves which servers to publish to the publisher.
- **`upstreamAuth`**: the name of an upstream authentication a loaded extension registered (see [Upstream Authentication](../fhir-proxy#upstream-authentication)). Every request to the server then goes through it, and the caller's token is never forwarded to the server. `null` forwards the caller's token again. A name no loaded extension registered is refused with `400`, which lists the available ones; `GET /admin/fhir-servers` lists them as `upstreamAuthOptions`. Changing it re-reads the server's `CapabilityStatement` through the new authentication. Unset by default.

## DICOM Servers

PACS/DICOMweb servers are managed separately, and the [DICOMweb Proxy](../dicomweb-proxy.md) describes how requests reach them. `GET /dicom-servers/` and `GET /dicom-servers/:server_id/status` are public discovery reads; the viewer app is any enabled registered SMART app, or one bundled with the proxy.

<!-- generated:admin-routes /admin/dicom-servers -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/dicom-servers/` | List DICOM Servers |
| `POST` | `/admin/dicom-servers/` | Add DICOM Server |
| `GET` | `/admin/dicom-servers/:server_id` | Get DICOM Server |
| `PUT` | `/admin/dicom-servers/:server_id` | Update DICOM Server |
| `DELETE` | `/admin/dicom-servers/:server_id` | Delete DICOM Server |
| `GET` | `/admin/dicom-servers/:server_id/status` | DICOM Server Status |
| `GET` | `/admin/dicom-servers/viewer-app` | Get DICOM Viewer App |
| `PUT` | `/admin/dicom-servers/viewer-app` | Set DICOM Viewer App |
<!-- /generated:admin-routes -->

## Related

- [FHIR Proxy](../fhir-proxy.md): the request pipeline that processes proxied requests
- [SMART Apps](./smart-apps.md): apps that access FHIR servers through the proxy
- [Scope Management](./scope-management.md): scopes enforced at the proxy layer
- [Monitoring](./monitoring.md): server availability, response times, and the audit trail
