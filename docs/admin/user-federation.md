# User Federation

User Federation connects LDAP directories to the realm, so directory users sign in with their directory credentials and are imported into Keycloak and kept in sync.

## Adding an LDAP Provider

`POST /admin/user-federation/` takes a `name` and a `config`. `config.connectionUrl` (`ldap://` or `ldaps://`) and `config.usersDn` are required; the rest have defaults:

| Field | Default | Description |
|---|---|---|
| `bindDn`, `bindCredential` | | DN and password to bind with |
| `vendor` | | `ad`, `rhds`, `tivoli`, `edirectory` or `other` |
| `usernameLDAPAttribute`, `rdnLDAPAttribute` | `uid` | Attributes holding the username and the RDN |
| `uuidLDAPAttribute` | `entryUUID` | Attribute holding a stable id |
| `userObjectClasses` | `inetOrgPerson, organizationalPerson` | Object classes of user entries |
| `customUserSearchFilter` | | Extra LDAP filter for user searches |
| `searchScope` | `2` | `1` for one level, `2` for the subtree |
| `editMode` | `READ_ONLY` | `READ_ONLY`, `WRITABLE` or `UNSYNCED`: whether Keycloak writes changes back |
| `pagination` | `true` | Page through large directories |
| `importEnabled` | `true` | Import users into Keycloak's database |
| `syncRegistrations` | `false` | Write users registered in Keycloak back to the directory |
| `fullSyncPeriod`, `changedSyncPeriod` | `-1` | Periodic sync in seconds; `-1` turns it off |
| `startTls`, `connectionTimeout`, `readTimeout`, `connectionPooling`, `trustEmail` | | Connection and trust settings |

## Connection Testing

`POST /admin/user-federation/test-connection` checks network reachability and the TLS handshake. `POST /admin/user-federation/test-authentication` also binds with the DN and credential. A configuration that passes the first and fails the second has a credential problem.

## Synchronization

`POST /admin/user-federation/:id/sync` runs a full sync, which imports every user matching the filter, or a changed-users sync, which imports only those modified since the last run and suits a large directory. The two teardown actions differ: `remove-imported` deletes the users that came from this provider, while `unlink` keeps them in Keycloak and only severs the federation link.

## Mappers

Attribute mappers decide which directory attributes reach the Keycloak user, which makes them a prerequisite for SMART launches: a directory user without the `fhirUser` attribute cannot be resolved to a FHIR resource.

`GET /admin/user-federation/:id/mapper-types` lists the mapper types Keycloak offers for the provider, with the properties each takes, so a mapper can be configured for any LDAP vendor. There is no provisioning action: the directory attribute that holds the FHIR reference differs between deployments (`fhirUser`, an employee number, a vendor-specific OID), so the admin chooses the source attribute.

## API Endpoints

<!-- generated:admin-routes /admin/user-federation -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/user-federation/` | List LDAP Federations |
| `POST` | `/admin/user-federation/` | Create LDAP Federation |
| `GET` | `/admin/user-federation/:id` | Get LDAP Federation |
| `PUT` | `/admin/user-federation/:id` | Update LDAP Federation |
| `DELETE` | `/admin/user-federation/:id` | Delete LDAP Federation |
| `GET` | `/admin/user-federation/:id/mapper-types` | List LDAP Mapper Types |
| `GET` | `/admin/user-federation/:id/mappers` | List LDAP Mappers |
| `POST` | `/admin/user-federation/:id/mappers` | Create LDAP Mapper |
| `PUT` | `/admin/user-federation/:id/mappers/:mapperId` | Update LDAP Mapper |
| `DELETE` | `/admin/user-federation/:id/mappers/:mapperId` | Delete LDAP Mapper |
| `POST` | `/admin/user-federation/:id/remove-imported` | Remove Imported Users |
| `POST` | `/admin/user-federation/:id/sync` | Sync LDAP Users |
| `POST` | `/admin/user-federation/:id/unlink` | Unlink Federated Users |
| `GET` | `/admin/user-federation/count` | Get User Federation Count |
| `POST` | `/admin/user-federation/test-authentication` | Test LDAP Authentication |
| `POST` | `/admin/user-federation/test-connection` | Test LDAP Connection |
<!-- /generated:admin-routes -->
