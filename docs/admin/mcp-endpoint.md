# MCP Endpoint

The built-in MCP endpoint serves the admin API to MCP clients. Its configuration decides whether it is served at all and which tools and resources it exposes. The transport, OAuth discovery, audience rules and environment variables are on [MCP HTTP Server](../MCP_HTTP_SERVER.md).

## Configuration

`GET /admin/mcp-endpoint/` returns the configuration with every tool and resource and whether it is exposed; `PATCH /admin/mcp-endpoint/` changes the fields it is sent.

| Field | Meaning |
|---|---|
| `enabled` | Master switch. When false, `/mcp` answers 404 to every request. It has no environment variable. |
| `enabledTools` | Allowlist. When non-null it wins outright: only these are exposed. |
| `disabledTools` | Blocklist, used while `enabledTools` is null. |
| `exposeResourcesAsTools` | Registers the unified `read_resource` tool alongside the MCP resources. |
| `prefabUi` | Tool results render as interactive views in MCP Apps hosts such as VS Code or Claude Desktop instead of plain text and JSON. Tools then stop advertising an `outputSchema`, because the view carries their structured result. `null` follows the deployment default, `MCP_PREFAB_UI`, which is off unless set to `true`. |

A deployment with no saved configuration starts with an empty allowlist, so it exposes only the protected tools below until an admin enables more.

The configuration is stored with the admin configuration (PostgreSQL when `DATABASE_URL` is set, otherwise `DATA_DIR/mcp-endpoint.json`) and read through a short cache, so a change reaches every backend instance within seconds and needs no restart. The path comes from `MCP_ENDPOINT_PATH` and defaults to `/mcp`.

## Tools and resources

`PUT /admin/mcp-endpoint/tools/:toolName` with `{ "exposed": false }` hides one tool, and `true` exposes it again. It writes to the allowlist while one is set, otherwise to the blocklist. `GET` routes are published as MCP resources, a fixed URI for a static path and an RFC 6570 template for a parameterized one, and the same lists govern them.

These stay exposed whatever the configuration says, so the route that would undo a change is always reachable:

<!-- generated:protected-tools -->
| Route | Tool |
|---|---|
| `GET /admin/mcp-endpoint/` | `get_admin_mcp-endpoint_` |
| `PATCH /admin/mcp-endpoint/` | `update_admin_mcp-endpoint_` |
| `PUT /admin/mcp-endpoint/tools/:toolName` | `update_admin_mcp-endpoint_tools_toolName` |
<!-- /generated:protected-tools -->

Two tools are not derived from routes: `search_documentation`, a semantic search over these docs, and `read_resource`, present while `exposeResourcesAsTools` is on. What a given MCP client sees is filtered again per request by the roles on its token; see [Roles](../MCP_HTTP_SERVER.md#roles).

## Routes

<!-- generated:admin-routes /admin/mcp-endpoint -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/mcp-endpoint/` | Get MCP endpoint status |
| `PATCH` | `/admin/mcp-endpoint/` | Update MCP endpoint configuration |
| `PUT` | `/admin/mcp-endpoint/tools/:toolName` | Toggle a single MCP tool |
<!-- /generated:admin-routes -->
