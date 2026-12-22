---
layout: home

hero:
  name: Proxy Smart
  text: Healthcare Interoperability Proxy
  tagline: An authorization layer between SMART apps and FHIR servers that stores no clinical data.
  actions:
    - theme: brand
      text: Get Started
      link: /deployment
    - theme: alt
      text: Architecture
      link: /fhir-proxy

features:
  - title: Stateless by design
    details: Requests pass through to your FHIR servers. Nothing clinical is persisted here, so the proxy is never the system of record.
  - title: SMART App Launch 2.2.0
    details: OAuth 2.0 with PKCE, JWT validation, scope enforcement and refresh tokens, verified against Inferno.
  - title: Administered, not configured
    details: Apps, users, servers, scopes, and identity providers are managed through a React admin UI backed by Keycloak.
  - title: Readable by agents
    details: The same admin surface is exposed over MCP at /mcp, so an AI client can operate the platform through the tools the UI uses.
---

# Proxy Smart

Proxy Smart sits between SMART on FHIR applications and the FHIR servers that hold the records. It terminates the OAuth flow, validates and narrows scopes, enforces the patient's consent, read as [IHE Privacy Consent on FHIR (PCF)](https://profiles.ihe.net/ITI/PCF/) Intermediate, and forwards what survives. Clinical data is never stored on the way through, which keeps the proxy out of the compliance surface that holding records would create.

Around that core sit an admin dashboard for the platform itself, a patient picker for standalone launches, an App Store for the SMART apps a deployment registers, and an MCP endpoint that exposes the admin API to AI clients.

## Where it sits

```
┌─────────────────────────────────────────────────────────────┐
│                          Frontends                          │
│   Admin UI │ Patient Picker │ registered SMART apps         │
└──────────────────────────┬──────────────────────────────────┘
                           │ SMART App Launch 2.2.0
┌──────────────────────────▼──────────────────────────────────┐
│                    Proxy Smart Backend                        │
│  Elysia/Bun │ OAuth Proxy │ FHIR Proxy │ MCP Server          │
└──────────┬──────────┬──────────┬────────────────────────────┘
           │          │          │
     ┌─────▼───┐ ┌────▼────┐ ┌──▼───────┐
     │Keycloak │ │FHIR R4  │ │Orthanc   │
     │  (IdP)  │ │Server(s)│ │(DICOMweb)│
     └─────────┘ └─────────┘ └──────────┘
```

Keycloak is the identity provider; the proxy never issues its own tokens. FHIR servers and DICOMweb endpoints are registered at runtime through the admin UI rather than baked into configuration.

## Apps

Every image ships two apps:

| App | Path | Source | Purpose |
|-----|------|--------|---------|
| [Admin UI](./apps/admin-ui.md) | `/webapp` | [proxy-smart/proxy-smart-admin-ui](https://github.com/proxy-smart/proxy-smart-admin-ui) (private) | Platform administration dashboard |
| [Patient Picker](./apps/patient-picker.md) | `/patient-picker` | `packages/patient-picker/` | Patient selection during standalone SMART launch |

The admin UI is a separate product from its own repository; a deployment that mounts its build serves it at `/webapp`. A deployment without it still works: every admin surface is reachable over the API and, since each admin route is derived into an MCP tool, over `/mcp` as well.

The App Store at `/apps` starts empty. SMART apps are registered through the admin API or the admin UI and run wherever their vendor hosts them.

### Compatible apps

Max Health builds SMART apps that run on Proxy Smart: [Patient Portal](https://patient.maxhealth.tech), [Consent Manager](https://consent.maxhealth.tech) and [DTR](https://dtr.maxhealth.tech). They are separate products with their own releases and are registered like any other app.

## Where to start

If you are deploying the platform, read [Deployment](./deployment.md) and then [Environment Variables](./environment-variables.md). If you are integrating an app against it, [OAuth & Authentication](./oauth-authentication.md) and the [FHIR Proxy](./fhir-proxy.md) describe the two surfaces you will talk to. If you are assessing spec conformance, the [SMART 2.2.0 Checklist](./SMART_2.2.0_CHECKLIST.md) tracks implementation status and [Compliance Reports](./compliance-reports.md) publishes the Inferno results from each environment.

Everything else is in the sidebar.

## External references

- [SMART App Launch Framework](https://hl7.org/fhir/smart-app-launch/)
- [FHIR R4 Specification](https://hl7.org/fhir/R4/)
- [OAuth 2.0 RFC](https://tools.ietf.org/html/rfc6749)
- [OpenID Connect](https://openid.net/connect/)
