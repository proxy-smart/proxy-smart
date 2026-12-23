# Proxy Smart

<p align="center">
  <strong>A proxy that adds OAuth 2.0 and SMART App Launch authorization to existing FHIR servers, without storing clinical data.</strong>
</p>

<!-- Version & Spec Badges -->
<p align="center">
  <a href="https://github.com/proxy-smart/proxy-smart/releases"><img src="https://img.shields.io/github/v/release/proxy-smart/proxy-smart?include_prereleases&label=release&color=blue" alt="Version"></a>
  <a href="http://hl7.org/fhir/smart-app-launch/"><img src="https://img.shields.io/badge/SMART%20App%20Launch-2.2.0-green.svg" alt="SMART App Launch 2.2.0"></a>
  <a href="https://hl7.org/fhir/R4/"><img src="https://img.shields.io/badge/FHIR-R4%2FR4B-orange.svg" alt="FHIR R4/R4B"></a>
</p>

<!-- Compliance Badges -->
<p align="center">
  <a href="docs/compliance-reports.md"><img src="https://img.shields.io/badge/Inferno%20SMART%20STU2.2-passing%20on%20beta-2563eb?logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiPjxwYXRoIGQ9Ik05IDEybDIgMiA0LTQiLz48Y2lyY2xlIGN4PSIxMiIgY3k9IjEyIiByPSIxMCIvPjwvc3ZnPg==" alt="Inferno SMART STU2.2 passing on beta"></a>
  <a href="https://github.com/proxy-smart/proxy-smart/actions/workflows/smart-compliance-tests.yml"><img src="https://github.com/proxy-smart/proxy-smart/actions/workflows/smart-compliance-tests.yml/badge.svg" alt="Inferno Tests"></a>
</p>

<!-- Tech Stack Badges -->
<p align="center">
  <img src="https://img.shields.io/badge/Bun-1.x-f9f1e1?logo=bun" alt="Bun">
  <img src="https://img.shields.io/badge/TypeScript-6-3178c6?logo=typescript" alt="TypeScript">
  <img src="https://img.shields.io/badge/Elysia-1.x-7c3aed?logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMzIiIGhlaWdodD0iMzIiPjwvc3ZnPg==" alt="Elysia">
  <img src="https://img.shields.io/badge/React-19-61dafb?logo=react" alt="React 19">
  <img src="https://img.shields.io/badge/Keycloak-26-4d4d4d?logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMzIiIGhlaWdodD0iMzIiPjwvc3ZnPg==" alt="Keycloak">
  <a href="LICENSE-DUAL.md"><img src="https://img.shields.io/badge/license-AGPL--3.0%20%2F%20Commercial-blue" alt="License"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> •
  <a href="#features">Features</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#documentation">Documentation</a> •
  <a href="https://discord.gg/FshSApM7">Discord</a>
</p>

---

## What is Proxy Smart?

Proxy Smart sits between your SMART apps and FHIR servers, handling authentication and authorization. It doesn't store any clinical data -- requests pass through to your existing FHIR servers, and the proxy manages OAuth flows and access control.

| You provide | Proxy Smart handles |
|---|---|
| A FHIR server (HAPI FHIR, Microsoft FHIR Server, AWS HealthLake, etc.) | SMART App Launch 2.2.0 flows |
| Keycloak (included in Docker setup) | OAuth 2.0 authorization & token management |
| Your SMART apps | Scope-based access control & FHIR proxying |

## Quick Start

To try Proxy Smart without installing anything, use the free sandbox or a hosted test instance at [developers.maxhealth.tech](https://developers.maxhealth.tech).

To run it yourself:

**Requirements:** Node.js ≥18, Bun ≥1.0, Docker

```bash
# Clone the repository
git clone https://github.com/proxy-smart/proxy-smart.git
cd proxy-smart

# GitHub Packages asks for a token, for public packages too (see below)
export GH_PACKAGES_TOKEN=<GitHub token>

# Install workspace dependencies
bun install

# Start the dev stack (Keycloak, PostgreSQL, Orthanc, backend container)
bun run docker:dev

# Or run the backend locally against that stack
bun run dev
```

`GH_PACKAGES_TOKEN` is a classic GitHub personal access token with the `read:packages` scope, or `$(gh auth token)` when the GitHub CLI has that scope.

Then open:

| Service | URL |
|---|---|
| Backend API | http://localhost:8445 |
| Admin UI | http://localhost:8445/webapp/ |
| Keycloak | http://localhost:8080 |
| Orthanc (DICOMweb) | http://localhost:8042 |

The dev stack talks to the public test FHIR server `hapi.fhir.org` until you register your own through the admin API or the admin UI. The admin UI is a separate product from its own repository and not part of this repository or its image, so `/webapp` serves an explanatory page unless a deployment mounts the UI there; the admin API and `/mcp` carry the same surface.

## Features

### 🔐 Stateless FHIR Proxy

No clinical data in the proxy means a smaller attack surface, simpler compliance (HIPAA, GDPR), and less infrastructure to manage. What nodes must share (revocations, spent launch codes and client assertions, sessions, settings) lives in PostgreSQL, so backend nodes are interchangeable. Audit logging for access patterns and OAuth flows is available when needed.

### 🏥 SMART App Launch 2.2.0

Implements the [SMART App Launch](http://hl7.org/fhir/smart-app-launch/) specification: EHR and standalone launch, PKCE (S256 only), SMART v1 and v2 scopes, launch context, token introspection and revocation, backend services, and enterprise SSO via SAML 2.0 and OIDC. The [implementation checklist](docs/SMART_2.2.0_CHECKLIST.md) gives the status of every requirement, including the few still open.

### 🖥️ Admin API, CLI and MCP

Every setting (SMART apps, FHIR server connections, users, scopes, access posture) is managed through the admin API, the `proxy-smart` CLI or the MCP endpoint, with no manual config editing. The admin dashboard is a separate product that a deployment can mount at `/webapp`.

### 🐳 Docker-Ready

One-command development and production deployments with Docker Compose, including mono-container and multi-container options.

## Architecture

```
SMART App → Proxy Smart → FHIR Server
                ↓
            Keycloak (OAuth)
```

```mermaid
graph TB
    subgraph Clients
        A[Admin UI]
        B[SMART Apps]
        C[AI Clients]
    end
  
    subgraph "Proxy Smart (Bun/Elysia)"
        D[FHIR Proxy]
        E[OAuth Endpoints]
        F[WebSocket]
        M[MCP Server]
    end
  
    subgraph Identity
        H[Keycloak]
        I[(PostgreSQL)]
    end
  
    subgraph "Data Sources"
        K[FHIR Servers]
        L[Orthanc / DICOMweb]
    end
  
    A --> D
    A --> F
    B --> E
    B --> D
    C --> M
  
    E --> H
    D --> H
    M --> H
    H --> I
  
    D --> K
    D --> L
```

### Workspaces

| Workspace | Description |
|---|---|
| `backend/` | Elysia API server, FHIR proxy, OAuth endpoints, MCP server |
| `packages/auth/` | SMART authorization layer -- launch context, scope narrowing, token enrichment (internal, unpublished) |
| `packages/api-client/` | API client generated from the backend's OpenAPI spec |
| `packages/cli/` | `proxy-smart` admin CLI |
| `packages/app-store/` | App catalog visibility and publication state |
| `packages/site-kit/` | Server-rendered site chrome, app icons and base stylesheet shared by every Proxy Smart page |
| `packages/guards/` | Zero-dependency type guards and the access posture contract |
| `packages/patient-picker/` | Patient selection UI for standalone SMART launch |
| `deploy/<env>/` | Per-environment App Store seed; `default`, used by a plain image build, is empty |
| `testing/` | Inferno compliance configs per stage (`dev`, `alpha`, `beta`, `production`) and the Playwright e2e harness |

The admin dashboard is a separate product from its own repository (`proxy-smart/proxy-smart-admin-ui`). A deployment mounts its build at `backend/public/webapp`, which the backend serves at `/webapp`, or points `/webapp` elsewhere with `ADMIN_UI_URL`. Package boundaries and what is published are covered in [docs/packages.md](docs/packages.md).

### Tech Stack

| Layer | Technologies |
|---|---|
| **Backend** | Bun, Elysia, TypeScript |
| **Frontend** | React 19, Vite, Tailwind CSS |
| **Identity** | Keycloak + PostgreSQL |
| **Testing** | `bun test`, Playwright, Inferno, a [security test suite](docs/compliance-reports.md#adversarial-multi-node-suite) that attacks the authorization model on two backend nodes, and a [ZAP baseline scan](docs/compliance-reports.md#dynamic-web-scan) of every beta deployment |
| **Infra** | Docker Compose, Caddy |

> PostgreSQL only stores user/config data. Clinical data stays on your FHIR servers.

## Access Control Pipeline

Every FHIR proxy request runs through a layered security pipeline:

```
Request → JWT Validation → Consent + IAL → SMART Scopes → Role-Based Filtering → FHIR Server
```

| Step | What it does | Default |
|---|---|---|
| **JWT Validation** | Verifies token signature, expiry, issuer and revocation | Always active |
| **Audience Binding** | Accepts a token only at the FHIR server its `aud` names | **Enforced** |
| **Consent + IAL** | Enforces the patient's FHIR Consents, read as IHE Privacy Consent on FHIR (PCF) 1.1.0 Intermediate, and the identity assurance level | **Enforced** |
| **SMART Scope Enforcement** | Checks the token's `scope` claim permits the requested resource type and operation (e.g., `patient/Observation.read` → allow GET on Observation). Supports SMART v1 and v2 scope syntax. | **Enforced** |
| **Role-Based Filtering** | Confines a patient-level grant or a patient user to one patient's compartment. A practitioner's reach is governed by the patient's Consent. | **Enforced** |

Each stage runs in `enforce` (blocks with HTTP 403), `audit-only` (logs what `enforce` would refuse and lets the request through) or `disabled`. The defaults are declared once, in [`backend/src/lib/access-posture.json`](backend/src/lib/access-posture.json), and a probe fails any deployment that enforces less than it declares; see [Access posture](docs/fhir-proxy.md#access-posture). The variables that override them for one deployment, with every other setting the backend reads, are in [Environment Variables](docs/environment-variables.md).

## Scalability

Backend nodes share their state through PostgreSQL, so the proxy scales by adding nodes, and sign-in and token issuance scale with Keycloak. The figures below are Keycloak's own published benchmarks, not measurements of Proxy Smart; Proxy Smart's own performance testing is still open (see Roadmap).

### Official Keycloak Benchmarks ([source](https://www.keycloak.org/high-availability/single-cluster/introduction))

| Metric | Regularly Tested | Max Tested |
|---|---|---|
| **Users** | 1,000,000 | 30,000,000 |
| **Password logins/sec** | 300 | 1,000 |
| **Token refreshes/sec** | -- | 20,000 |
| **Client credential grants/sec** | -- | 2,000 |

### CPU Sizing ([source](https://www.keycloak.org/high-availability/multi-cluster/concepts-memory-and-cpu-sizing))

| Operation | vCPU per unit |
|---|---|
| 15 password logins/sec | 1 vCPU |
| 120 client credential grants/sec | 1 vCPU |
| 120 refresh token requests/sec | 1 vCPU |

Base memory per Keycloak pod: **1,250 MB** (includes caches for 10,000 sessions).

### Keycloak's Largest Tested Setup

6 Pods across 3 AWS availability zones, each with 40 vCPU / 8 GB RAM, backed by Aurora PostgreSQL multi-AZ -- achieving **1,000 logins + 20,000 token refreshes per second**. CPU usage scales linearly with request count.

## Documentation

<table>
<tr>
<td width="50%" valign="top">

### Getting Started
- [Documentation index](docs/index.md) -- every page, grouped
- [Deployment](docs/deployment.md)
- [Environment Variables](docs/environment-variables.md)
- [Packages](docs/packages.md)

### Core
- [FHIR Proxy](docs/fhir-proxy.md)
- [OAuth & Authentication](docs/oauth-authentication.md)
- [DICOMweb Proxy](docs/dicomweb-proxy.md)

</td>
<td width="50%" valign="top">

### Administration
- [Admin API areas](docs/admin/index.md): apps, users, servers, scopes, identity providers, branding, monitoring

### SMART on FHIR
- [SMART 2.2.0 Implementation Status](docs/SMART_2.2.0_CHECKLIST.md)
- [Compliance Reports](docs/compliance-reports.md)

### AI & MCP
- [MCP HTTP Server](docs/MCP_HTTP_SERVER.md)
- [Backend API Tools](docs/BACKEND_API_TOOLS.md)
- [Claude Code / Codex plugin](https://github.com/proxy-smart/plugins/blob/main/proxy/README.md)
- [Plugin for the public beta](https://github.com/proxy-smart/plugins/blob/main/proxy-beta/README.md)

### Technical
- [Version Management](docs/tutorials/version-management.md)

</td>
</tr>
</table>

## Docker

```bash
# Development (Keycloak, PostgreSQL, Orthanc, backend)
bun run docker:dev
# → http://localhost:8445/webapp/

# Production (separate containers)
bun run docker:prod
# → Backend: http://localhost:8445
# → Keycloak: http://localhost:8080
```

<details>
<summary>All Docker commands</summary>

| Command | Description |
|---|---|
| `bun run docker:dev` | Start dev containers |
| `bun run docker:dev:build` | Build and start |
| `bun run docker:dev:down` | Stop |
| `bun run docker:dev:logs` | View logs |
| `bun run docker:prod` | Start prod containers |
| `bun run docker:prod:build` | Build and start |
| `bun run docker:prod:down` | Stop |
| `bun run docker:prod:logs` | View logs |
| `bun run docker:backend` | Build the backend image |
| `bun run docker:mono` | Build the mono-container image |
| `bun run docker:up` / `docker:down` / `docker:logs` | Base stack (Keycloak + PostgreSQL) |
| `bun run keycloak:start` / `keycloak:stop` | Keycloak only |

</details>

## Roadmap

See [Releases](https://github.com/proxy-smart/proxy-smart/releases) for the version on each channel.

The SMART App Launch 2.2.0 surface is in, including POST authorization, token revocation, per-entry checks for batch and transaction Bundles, standalone encounter selection, App State and Task launch. The Inferno SMART App Launch STU2.2 suite passes on the CI stack and on beta; production runs a read-only consent-enforcement probe instead, because the suite writes clients and FHIR fixtures.

Still open on the protocol side: the seeded development realm registers wildcard redirect URIs, the `fhirUser` claim inside the `id_token` can be relative, and constrained scopes have not yet been shown reaching a token end to end. Before `v1.0.0` there is also hardening: an external penetration test and performance testing. Rate limiting on the OAuth credential endpoints is available and off by default (`AUTH_RATE_LIMIT_PER_MINUTE`).

See the [implementation checklist](docs/SMART_2.2.0_CHECKLIST.md) for the per-requirement status.

## Branching Strategy

| Branch | Purpose |
|---|---|
| `main` | Production releases (auto-tagged) |
| `test` | Beta releases (`-beta` suffix) |
| `develop` | Alpha releases (`-alpha` suffix) |
| `dev/*` | Feature branches, built and tested on every push |

Versions are computed at build time from the commit; see [Version Management](docs/tutorials/version-management.md).

## Contributing

1. Fork the repo
2. Create a branch (`dev/your-feature`)
3. Make changes with tests
4. Submit PR

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

Dual licensed:

- **AGPL v3** -- open source / non-commercial use
- **Commercial license** -- available for proprietary use

See [LICENSE-DUAL.md](LICENSE-DUAL.md) for details.

## Support

- 💬 [Discord](https://discord.gg/FshSApM7)
- 📖 [Documentation](docs/)
- 🐛 [GitHub Issues](https://github.com/proxy-smart/proxy-smart/issues)

---

<p align="center">
  <a href="http://hl7.org/fhir/smart-app-launch/">SMART App Launch</a> •
  <a href="https://hl7.org/fhir/R4/">FHIR R4</a> •
  <a href="https://www.keycloak.org/">Keycloak</a>
</p>
