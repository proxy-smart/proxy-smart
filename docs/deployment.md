# Deployment

Proxy Smart uses Docker Compose for deployment. Multiple compose files target different environments.

## Compose Files

| File | Purpose |
|---|---|
| `docker-compose.yml` | Base infrastructure (Keycloak + PostgreSQL) |
| `docker-compose.postgres.yml` | The PostgreSQL service every other file extends; deploy it alongside whichever stack you run |
| `docker-compose.development.yml` | Development: extends the base Keycloak and PostgreSQL services and adds Orthanc PACS and the backend, against public test FHIR servers |
| `docker-compose.prod.yml` | Production with built backend image and required secrets |
| `docker-compose.beta.yml` | Beta/staging environment |
| `docker-compose.caddy.yml` | Adds Caddy reverse proxy with automatic HTTPS |

## Quick Start (Development)

Installing the dependencies needs a GitHub token in `GH_PACKAGES_TOKEN`; the [README](https://github.com/proxy-smart/proxy-smart#quick-start) says where to get it.

Pick one of the two stacks; both bind Keycloak to port `8080`, so they cannot run side by side.

```bash
# Infrastructure only (Keycloak + PostgreSQL), backend on the host
docker compose up -d
cd backend && bun install && bun run dev

# Full development stack (adds Orthanc and the backend container)
docker compose -f docker-compose.development.yml up -d
```

The development stack provides:
- **Keycloak** on port `8080` (admin/admin)
- **PostgreSQL** on port `5432`
- **Orthanc PACS** on port `8042` (HTTP and DICOMweb)
- **Backend** on port `8445`, either from the compose `app` service or locally with `bun run dev`

No FHIR server runs locally. `FHIR_SERVER_BASE` in the development compose points at the public `hapi.fhir.org` test server; register your own through the admin API to replace it.

## Upgrading from an older version

Admin settings are read from the admin config store only. To keep settings saved by a version before 0.9.16:

1. Run 0.9.15 once. It moves DICOM servers into the store by itself.
2. In that version, save a change to one FHIR server and to one scope set, which stores both lists.
3. Without a database, rename `app-store-config.json` in the data directory to `app-store.json`.

Startup adds the `proxy-smart-admin` role to a realm that lacks it, and gives it its Keycloak rights if it has none. From 0.10.0 on, plain `admin` and `realm-admin` realm roles grant no admin access, so assign `proxy-smart-admin` to every administrator before upgrading (see [The `proxy-smart-admin` role](keycloak-features.md#the-proxy-smart-admin-role)).

## Production Deployment

### Prerequisites

Set required environment variables or use a `.env` file:

```bash
KC_DB_PASSWORD=<secure-password>
POSTGRES_PASSWORD=<secure-password>
KEYCLOAK_ADMIN_CLIENT_SECRET=<service-account-secret>
KEYCLOAK_REALM_FILE=<path to your realm-export.json>
```

### Bring your own realm

`Dockerfile.keycloak` builds a Keycloak image with the login theme, the feature
flags and the optimized build, and **no realm at all**. That is deliberate: a
realm names your users, clients and identity providers, so there is no sensible
default to ship. Keycloak with no realm fails loudly; Keycloak with someone
else's realm does not.

`KEYCLOAK_REALM_FILE` has no default for the same reason. Point it at your own
export and compose mounts it into the import directory.

To make one, start from `keycloak/realm-export.json` and then:

- remove the seeded `admin`, `doctor`, `testuser` and `sam` accounts, whose passwords
  are published in this repository
- replace the `admin-service` client secret, likewise published
- keep the `default-roles-proxy-smart` composite declared in both
  `realm.defaultRole` and `roles.realm[]` (see
  [keycloak-features.md](keycloak-features)), or every user silently gets no roles

`backend/test/realm-export-importable.test.ts` encodes the constraints that stop
Keycloak booting: column-width limits and rejected fields. Point it at your file
with `REALM_EXPORT_PATHS=/path/to/realm-export.json bun test` to check it before
you deploy.

The backend enforces the secret rule at startup too: with `NODE_ENV=production`
it refuses to start when `KEYCLOAK_ADMIN_CLIENT_SECRET` is still the fixture
value.

### Deploy

```bash
docker compose -f docker-compose.prod.yml up -d
```

### Production Architecture

```
Internet  ──►  Caddy (HTTPS)  ──►  Backend (:8445)  ──►  FHIR Server(s)
                                       │
                                       ├──►  Keycloak (:8080)
                                       └──►  Orthanc PACS (optional)
```

The production compose builds the backend from `Dockerfile` and Keycloak from `Dockerfile.keycloak`:
- Backend image includes the Admin UI and Patient Picker as static files
- Keycloak uses PostgreSQL for persistence
- Realm configuration is mounted from `$KEYCLOAK_REALM_FILE` (the image ships none)

### With Caddy (HTTPS)

```bash
docker compose -f docker-compose.prod.yml -f docker-compose.caddy.yml up -d
```

Caddy provides automatic TLS certificate provisioning via Let's Encrypt.

## Services

### Keycloak

- **Image**: `quay.io/keycloak/keycloak:26.8.3` (see [keycloak-features.md](keycloak-features.md) for the pin and upgrade checklist)
- **Purpose**: OAuth 2.0 / OIDC identity provider
- **Health check**: HTTP on port 9000 (`/health/ready`)
- **Realm import**: Auto-imports whatever is in `/opt/keycloak/data/import/` on first start. The image ships no realm; supply one (see [Bring your own realm](#bring-your-own-realm))
- **Features**: `cimd` and `resource-indicators` (RFC 8707) enabled at build time. Standard token exchange and federated client auth are on by default

#### The first administrator

Declare one user in your realm file with the roles `default-roles-proxy-smart` and
`proxy-smart-admin`. With an external identity provider, leave out `credentials`: there is
then no password in the file, and with `trustEmail` set on the provider the first sign-in
links to this account by email.

Do not add `"//"` pseudo-comment keys to the file. Keycloak parses
`users[]` into `UserRepresentation`, which rejects unknown fields, and the whole
realm import fails with `Unrecognized field "//"`, which stops Keycloak from
starting at all. JSON has no comments; document intent here instead.

### PostgreSQL

- **Image**: `postgres:16-alpine`
- **Purpose**: Keycloak persistence
- **Init script**: `keycloak/database/init.sql` runs on first start
- **Volume**: `postgres_data` for data persistence

### Backend

- **Built from**: `Dockerfile` (multi-stage Bun build)
- **Port**: 8445
- **Serves**: Backend API, Admin UI (`/webapp/`), Patient Picker (`/patient-picker/`), docs (`/docs/`), App Store (`/apps/`)
- **Key env vars**: See [Environment Variables](environment-variables)

#### Apps in the image

The image ships the Patient Picker, built from `packages/patient-picker` in this repository. The Admin UI is a separate product from [proxy-smart/proxy-smart-admin-ui](https://github.com/proxy-smart/proxy-smart-admin-ui) and is not in the image: a deployment mounts its build at `/app/backend/public/webapp`, or sets `ADMIN_UI_URL` to serve it elsewhere. Without either, `/webapp` serves an explanatory page. Each admin UI release states the backend versions it works with as `proxySmart.apiCompat` in its package manifest; pair a backend with a release whose range covers it. The UI calls the backend through [`@proxy-smart/api-client`](packages.md), and its user guide ships in its own repository. Everything it does is also reachable through the [admin API](admin/).

The App Store starts empty: an image built with the default `DEPLOY_ENV` seeds it from `deploy/default/app-store.json`, which lists no apps. A SMART app is registered as a client through the admin API or the admin UI and published to the store from there (see [SMART Apps](admin/smart-apps#app-store)). The app itself runs wherever its vendor hosts it; the store links to its launch URL.

### Orthanc (Development)

- **Image**: `jodogne/orthanc-plugins:1.12.8`
- **Purpose**: DICOM PACS with DICOMweb support
- **Ports**: 8042 (HTTP/DICOMweb), 4242 (DICOM DIMSE)
- **Volume**: `orthanc_data_dev` for study persistence

## AWS CDK Deployment

The CDK stacks for Max Health's own AWS deployment live in the private
`proxy-smart-infra` repository, because they describe one operator's account
rather than the product. Self-hosting does not need them; the compose files
above are the supported path. They provide:
- ECS Fargate services
- RDS PostgreSQL
- CloudFront distribution
- ACM certificates
- VPC networking

## Networking

All services join the `proxy-smart-network` bridge network. Services communicate by container name:
- Backend → Keycloak: `http://keycloak:8080`
- Backend → FHIR: `FHIR_SERVER_BASE`, or servers registered through the admin API
- Backend → Orthanc: `http://orthanc:8042/dicom-web`
