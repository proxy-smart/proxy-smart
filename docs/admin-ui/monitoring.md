# Monitoring & Observability

Proxy Smart includes a comprehensive monitoring system covering OAuth flows, FHIR server health, consent decisions, and admin audit events. Each subsystem provides real-time SSE streams, REST query endpoints, and JSONL export.

## Overview

| Subsystem | Prefix | SSE Streams | REST Endpoints | Log Files (no database) |
|-----------|--------|-------------|----------------|-----------|
| **OAuth** | `/admin/monitoring/oauth` | 2 (events, analytics) | 5 | `logs/oauth-metrics/` |
| **FHIR Health** | `/admin/monitoring/fhir` | 2 (checks, summaries) | 2 | `logs/fhir-health/` |
| **FHIR Proxy** | `/admin/monitoring/fhir-proxy` | 2 (events, analytics) | 2 | `logs/fhir-proxy-metrics/` |
| **Auth Events** | `/admin/monitoring/auth` | 2 (events, analytics) | 2 | `logs/auth-events/` |
| **Email Events** | `/admin/monitoring/email` | 2 (events, analytics) | 2 | `logs/email-events/` |
| **Consent** | `/admin/monitoring/consent` | 2 (events, analytics) | 4 | `logs/consent-metrics/` |
| **Admin Audit** | `/admin/monitoring/admin-audit` | 2 (events, analytics) | 3 | `logs/admin-audit/` |
| **System Status** | `/health`, `/status`, `/admin/status` | -- | 3 | `logs/keycloak/` |

### Where events are kept

With a database configured (`DATABASE_URL` or the `PG*` variables), the OAuth, FHIR proxy, auth, email, consent and admin audit events are stored in the shared `event_journal` table. Every backend node writes there, loads its recent events from it on startup and picks up what the other nodes wrote every few seconds, so each node's dashboard, stream and export show the whole deployment, and the audit log survives a node being replaced. Events expire after `ADMIN_AUDIT_RETENTION_DAYS` (admin audit, default 365) or `MONITORING_EVENT_RETENTION_DAYS` (everything else, default 7). While the database is unreachable a node keeps serving its own events from memory and writes them once it is back. A node that already kept a JSONL log moves it into the table on its first start with a database and renames the file to `*.jsonl.imported`. Without a database each node keeps its events in the JSONL files listed below.

All monitoring endpoints live under `/admin` and need an `Authorization: Bearer` token with an admin role, or the read-only `proxy-smart-auditor` role. SSE streams take the token in the header too, so read them with `fetch` rather than `EventSource`, which cannot send one. The REST reads are also available as MCP resources; the streams are not.

### Monitoring a deployment from outside

An external uptime checker or public status page should probe the unauthenticated `GET /health` instead. It always answers 200 while the process runs, so read the body: `status` is `healthy` when the FHIR servers and Keycloak are usable, `unhealthy` when sign-in cannot work (Keycloak unreachable, its realm missing, or its Admin API rejecting the backend's service account), and `degraded` for a partial outage such as a FHIR server down. Treat `unhealthy`, a 5xx, a timeout or a body without `status` as down, and `degraded` as a degraded service. `GET /admin/status` names the cause in `keycloak.reason` and `keycloak.adminApi`. Usage analytics are a separate concern and are not part of this monitoring.

## Admin UI

The **Monitoring** tab in the admin dashboard is a tabbed container with:

| Tab | Content |
|-----|---------|
| **Dashboard** | OAuth flow summary stats + FHIR server uptime widget |
| **FHIR Proxy** | Proxied FHIR request metrics -- throughput, response times, error rates by server and resource type |
| **OAuth** | Live OAuth event table and analytics charts with predictive insights |
| **Auth** | Keycloak authentication events (logins, failures, session activity) |
| **Email** | Email delivery events from Keycloak (verification, password reset) |
| **Door Access** | Physical access events, shown only when the deployment has a facility service |
| **Consent** | Consent decision monitoring dashboard |
| **Audit Log** | Admin audit event log with filtering and JSONL export |

FHIR server health is also shown on the main **Dashboard** page as a status card.

## OAuth Monitoring

Tracks all OAuth 2.0 authorization flows: token requests, refresh grants, authorization codes, errors.

### Endpoints -- `/admin/monitoring/oauth`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/events/stream` | SSE | Real-time OAuth flow events |
| `GET` | `/analytics/stream` | SSE | Real-time analytics updates |
| `GET` | `/events` | REST | Query events (filter: `limit`, `type`, `status`, `clientId`, `since`) |
| `GET` | `/analytics` | REST | Analytics snapshot (totals, rates, top clients, hourly stats) |
| `GET` | `/health` | REST | System health metrics + alerts |
| `GET` | `/analytics/export` | REST | Download the `/analytics` snapshot as JSON |
| `GET` | `/events/export` | REST | Download event log as JSONL |

### Analytics Fields

- `totalRequests`, `successfulRequests`, `failedRequests`, `successRate` -- counted over the last 24 hours. A silent sign-in (`prompt=none`) the identity provider declines with `login_required`, `interaction_required`, `consent_required` or `account_selection_required` counts as successful: the app then shows its sign-in. The event keeps the code
- `averageResponseTime`
- `activeTokens` -- access tokens issued in the window that have not expired yet; revocations are not subtracted
- `topClients` -- ranked by request count with per-client success rate
- `flowsByType` -- breakdown by grant type (authorization_code, refresh_token, etc.)
- `errorsByType` -- breakdown by error category
- `hourlyStats` -- time series (hour, success, error, total)
- `predictiveInsights` -- trend direction, next-hour forecast, anomaly risk assessment
- `weekdayInsights` -- per-weekday averages with projections

### Health

`/health` derives each status from the analytics window, once there are at least 10 OAuth requests to judge:

- `oauthServer.status` -- `unhealthy` at 50% failed requests, `degraded` at 10% or when requests average over 1 s. A refresh refused with `invalid_grant` is not a failure here: the session behind it ended (idle timeout, sign-out, withdrawn access). It still shows in `errorsByType`
- `network.status` -- the same failure thresholds, without the latency rule
- `tokenStore.status` -- `degraded` when the in-memory event buffer is full and analytics cover less than 24 hours

Each non-healthy status comes with an alert that names the numbers behind it.

### WebSocket Transport

An alternative WebSocket transport is available at `/oauth/monitoring/websocket` supporting bidirectional messaging (subscribe, unsubscribe, filter, ping/pong). Its `auth` message takes the same admin or auditor token. Connection info at `GET /oauth/monitoring/websocket/info`.

### Log Files

- `logs/oauth-metrics/oauth-events.jsonl` -- event log (one JSON object per line)
- `logs/oauth-metrics/oauth-analytics.json` -- latest analytics snapshot

## FHIR Server Health Monitoring

Background poller that checks every registered FHIR server (configured or added in the admin UI) every 30 seconds.

### How It Works

1. On startup, `FhirHealthLogger` initializes and replays recent checks from JSONL
2. `start()` begins polling -- asks each server's `/metadata` live, never from the metadata cache, over the same upstream connection (and client certificate) the proxy uses
3. Each check produces a `FhirHealthCheck` under the server's registered identifier, with its response time and status: `healthy` for a CapabilityStatement of a supported FHIR version, `degraded` for an answer the proxy cannot use or one slower than `FHIR_SLOW_RESPONSE_MS` (1000 ms by default), `unhealthy` for an HTTP error or no answer
4. Results are persisted to JSONL and broadcast to SSE subscribers
5. After each full sweep, uptime summaries are computed and broadcast

### Endpoints -- `/admin/monitoring/fhir`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/checks/stream` | SSE | Real-time per-check results |
| `GET` | `/summaries/stream` | SSE | Uptime summaries after each sweep |
| `GET` | `/checks` | REST | Query checks (filter: `serverUrl`, `limit`, `since`) |
| `GET` | `/summaries` | REST | Per-server uptime summaries |

### Summary Fields (per server)

- `serverName`, `serverUrl`, `currentStatus`
- `uptimePercent` -- percentage of checks the server answered, slowly or not
- `avgResponseTimeMs`, `p95ResponseTimeMs` -- average and 95th percentile response time across all checks; one check in 20 was slower than the p95
- `checksSlow` -- checks answered slower than `FHIR_SLOW_RESPONSE_MS`
- `checksTotal`, `checksHealthy`
- `lastChecked`, `lastError`
- `recentChecks` -- last ~1 hour of individual check results

### Log Files

- `logs/fhir-health/health-checks.jsonl` -- check history

### Memory Limits

Ring buffer holds 2,880 entries per server (~24 hours at 30-second intervals).

## FHIR Proxy Monitoring

Tracks all proxied FHIR requests with per-request metrics.

### Endpoints -- `/admin/monitoring/fhir-proxy`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/events/stream` | SSE | Real-time proxied request events |
| `GET` | `/analytics/stream` | SSE | Real-time analytics updates |
| `GET` | `/events` | REST | Query proxied request events |
| `GET` | `/analytics` | REST | Analytics snapshot (throughput, response times, errors) |

### Tracked Fields

Each proxied request logs: server name, HTTP method, resource path, resource type, status code, response time (ms), client ID, and error details (if any).

### Speed

Over the last 24 hours the analytics report `avgResponseTimeMs`, `p95ResponseTimeMs` and `maxResponseTimeMs`, and `slowRequestCount`: the requests slower than `slowResponseMs`, which is `FHIR_SLOW_RESPONSE_MS`. Each hour in `hourlyStats` carries its own `avgMs` and `p95Ms`, so a slow hour stands out even when the day's average does not.

## Auth Event Monitoring

Polls Keycloak authentication events (login, logout, session expiry, failed attempts) every 60 seconds.

### Endpoints -- `/admin/monitoring/auth`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/events/stream` | SSE | Real-time auth events |
| `GET` | `/analytics/stream` | SSE | Real-time analytics updates |
| `GET` | `/events` | REST | Query auth events |
| `GET` | `/analytics` | REST | Analytics snapshot |

## Email Event Monitoring

Polls Keycloak email delivery events (verification emails, password resets, account notifications) every 60 seconds.

### Endpoints -- `/admin/monitoring/email`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/events/stream` | SSE | Real-time email events |
| `GET` | `/analytics/stream` | SSE | Real-time analytics updates |
| `GET` | `/events` | REST | Query email events |
| `GET` | `/analytics` | REST | Analytics snapshot |

## Consent Monitoring

Tracks patient consent decisions during authorization flows.

### Endpoints -- `/admin/monitoring/consent`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/events/stream` | SSE | Real-time consent decisions |
| `GET` | `/analytics/stream` | SSE | Real-time analytics updates |
| `GET` | `/events` | REST | Query events (filter: `limit`, `decision`, `clientId`, `patientId`, `resourceType`, `since`) |
| `GET` | `/analytics` | REST | Analytics snapshot (last 24h) |
| `GET` | `/events/export` | REST | Download events as JSONL |
| `GET` | `/patients/:patientId/access-log` | REST | One patient's data access log; the patient reads their own at [`/api/consent/monitoring/access-log`](../patient-api.md#data-access-log) |

### WebSocket Transport

Available at `/consent/monitoring/websocket` with the same message protocol as the OAuth WebSocket.

### Analytics Fields

- `totalDecisions`, `permitRate`, `denyRate`
- `averageCheckDuration`, `cacheHitRate`
- `decisionsByMode` -- enforce, audit-only, disabled
- `decisionsByResourceType` -- e.g., Patient, Observation, MedicationRequest
- `topDeniedClients`, `topDeniedPatients`
- `hourlyStats`

### Event Fields

Each consent event includes:
- `decision` (permit/deny), `enforced`, `mode`
- `consentId`, `patientId`, `clientId`
- `resourceType`, `method`, `reason`
- `cached`, `checkDurationMs`
- IAL fields (Identity Assurance Level): `actualLevel`, `requiredLevel`, `sensitiveResource`

### Log Files

- `logs/consent-metrics/consent-events.jsonl` -- event log
- `logs/consent-metrics/consent-analytics.json` -- latest analytics

## Admin Audit Monitoring

Tracks all admin mutations (create, update, delete actions) with actor identification.

### Automatic Capture

The `adminAuditPlugin` hooks into the Elysia request lifecycle and captures every admin route mutation, so routes need no instrumentation of their own.

### Endpoints -- `/admin/monitoring/admin-audit`

| Method | Path | Type | Description |
|--------|------|------|-------------|
| `GET` | `/events/stream` | SSE | Real-time audit events (mutations only) |
| `GET` | `/analytics/stream` | SSE | Real-time analytics updates |
| `GET` | `/events` | REST | Query events (filter: `limit`, `action`, `resource`, `actor`, `success`, `since`) |
| `GET` | `/analytics` | REST | Analytics snapshot |
| `GET` | `/events/export` | REST | Download the audit log as JSONL, oldest first |

### Event Fields

- **Actor**: `sub`. The stored event and the JSONL export keep the user id only; `username` is looked up in Keycloak when an event is read or streamed, so the `actor` filter matches names too.
- **Request**: `method`, `path`, `action` (create/update/delete/action/read)
- **Target**: `resource` domain, `resourceId`
- **Result**: `statusCode`, `success`, `durationMs`
- `ipAddress`, `detail`

### Analytics Fields

- `totalActions`, `successRate`
- `actionsByType`, `actionsByResource`
- `topActors` -- most active admin users
- `hourlyStats`
- `recentFailures` -- last failed admin operations

### Log Files

- `logs/admin-audit/admin-audit.jsonl` -- the audit log without a database; a restart loads the last 7 days into memory

## System Status & Health

### `GET /health`

Liveness probe, public and answered from a status cached for 30 seconds. It answers 200 while the process runs; read `status` as described under [Monitoring a deployment from outside](#monitoring-a-deployment-from-outside):

```json
{
  "status": "healthy",
  "timestamp": "2026-03-24T12:00:00.000Z",
  "uptime": 86400000
}
```

`uptime` is in milliseconds.

### `GET /status`

Public: `overall`, `version` and `timestamp` from the same cached status.

### `GET /admin/status`

The full check, probed fresh, for admins and auditors:

- **FHIR Servers** -- per-server reachability, response time and upstream version
- **Keycloak** -- connection status, realm accessibility, Admin API access, last connected time
- **Memory** -- heap usage, RSS, external
- **Overall** -- aggregate health status

Keycloak connection events are logged to `logs/keycloak/connections.jsonl` and `logs/keycloak/last-connection.json`.

## SSE Stream Protocol

All SSE streams follow the same pattern:

1. **Connection event** -- sent immediately on connect
   ```
   data: {"type":"connection","message":"Connected to ...","timestamp":"..."}
   ```
2. **Data events** -- sent as they occur
   ```
   data: {"id":"...","type":"...","timestamp":"..."}
   ```
3. **Keepalive** -- every 30 seconds
   ```
   data: {"type":"keepalive","timestamp":"..."}
   ```

A stream unsubscribes and stops its keepalive when the client disconnects.

## Log Directory Structure

Without a database, a node keeps these files:

```
logs/
├── oauth-metrics/
│   ├── oauth-events.jsonl
│   └── oauth-analytics.json
├── fhir-health/
│   └── health-checks.jsonl
├── fhir-proxy-metrics/
│   └── fhir-proxy-events.jsonl
├── auth-events/
│   └── auth-events.jsonl
├── email-events/
│   └── email-events.jsonl
├── consent-metrics/
│   ├── consent-events.jsonl
│   └── consent-analytics.json
├── admin-audit/
│   └── admin-audit.jsonl
└── keycloak/
    ├── connections.jsonl
    └── last-connection.json
```

All JSONL files use newline-delimited JSON (one object per line). The export endpoints answer the same format, from the shared table when a database is configured.
