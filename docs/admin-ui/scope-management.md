# Scope Management

Manage SMART on FHIR client scopes in Keycloak. Scopes define what FHIR resources and operations an application is allowed to request access to.

## SMART Scope Format

Scopes follow the SMART v2 pattern:

```
{context}/{resource}.{interaction}[?param=value]
```

| Context | Meaning |
|---------|---------|
| `patient/` | Data where the in-context patient is the subject |
| `user/` | Data accessible to the authenticated user |
| `system/` | Backend service access (no user session) |

Interactions are any of `c` (create), `r` (read), `u` (update), `d` (delete) and `s` (search), in that order, such as `rs` or `cruds`. The SMART v1 forms `read`, `write` and `*` are accepted too.

Examples: `patient/Observation.rs`, `user/Patient.cruds`, `system/Bundle.read`.

## API Endpoints -- Client Scopes

<!-- generated:admin-routes /admin/smart-scopes -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/smart-scopes/` | List SMART Scopes |
| `POST` | `/admin/smart-scopes/` | Create SMART Scope |
| `PUT` | `/admin/smart-scopes/:scopeId` | Update SMART Scope |
| `DELETE` | `/admin/smart-scopes/:scopeId` | Delete SMART Scope |
| `POST` | `/admin/smart-scopes/batch` | Batch Create SMART Scopes |
<!-- /generated:admin-routes -->

### Batch Create

The batch endpoint accepts an array of scope names and creates any that don't already exist. This is the recommended way to provision a full set of SMART scopes for a new deployment.

```json
{
  "scopes": [
    "patient/Patient.read",
    "patient/Observation.read",
    "user/Patient.cruds",
    "launch/patient",
    "openid",
    "fhirUser"
  ]
}
```

## API Endpoints -- Protocol Mappers

Protocol mappers ensure that granted scopes appear correctly in access tokens. The scope-mappers endpoints check health and auto-fix missing mappers.

<!-- generated:admin-routes /admin/scope-mappers -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/scope-mappers/` | Get SMART Scope Mapper Status |
| `DELETE` | `/admin/scope-mappers/:scopeId/:mapperId` | Delete Protocol Mapper |
| `POST` | `/admin/scope-mappers/fix` | Fix Missing SMART Protocol Mappers |
<!-- /generated:admin-routes -->

### Mapper Health

`GET /admin/scope-mappers/` returns a status report indicating which scopes are missing their required protocol mappers. If any are missing, call `POST /admin/scope-mappers/fix` to auto-provision them.

## Common Scopes

These scopes are typically needed for SMART STU2 compliance:

| Scope | Purpose |
|-------|---------|
| `openid` | OpenID Connect identity |
| `fhirUser` | Include `fhirUser` claim in ID token |
| `launch/patient` | Request patient context in standalone launch |
| `launch/encounter` | Request encounter context |
| `offline_access` | Enable refresh tokens |
| `patient/Patient.read` | Read patient demographics |
| `patient/Observation.read` | Read clinical observations |
| `user/Patient.read` | Practitioner access to patients |

## API Endpoints -- Scope Sets

A scope set is a named, reusable list of scopes to assign to apps.

<!-- generated:admin-routes /admin/scope-sets -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/scope-sets/` | List scope sets |
| `POST` | `/admin/scope-sets/` | Create scope set |
| `GET` | `/admin/scope-sets/:id` | Get scope set by ID |
| `PUT` | `/admin/scope-sets/:id` | Update scope set |
| `DELETE` | `/admin/scope-sets/:id` | Delete scope set |
<!-- /generated:admin-routes -->

## Admin UI Sub-Tabs

The **SMART Config** page in the admin UI contains five sub-tabs:

- **Scopes** -- scope CRUD (documented above)
- **Scope Sets** -- reusable scope lists
- **Protocol Mappers** -- diagnostic view showing mapper health + one-click fix via `POST /admin/scope-mappers/fix`
- **Consent Enforcement** -- the consent mode and webhooks, see [FHIR Proxy](../fhir-proxy.md)
- **Access Control** -- the scope enforcement, role filtering, audience and tenant isolation modes

Launch context needs no configuration; see [Launch Context](./launch-context.md).

## Related

- [SMART Apps](./smart-apps.md) -- assign allowed scopes to app registrations
- [User Management](./user-management.md) -- users whose tokens carry these scopes

