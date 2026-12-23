# AI Tools

The AI Tools page controls the built-in MCP endpoint: whether it is served at all, and which of the backend's tools and resources it exposes to MCP clients.

## Accessing

Navigate to **AI Tools** in the admin sidebar. The page is a single view backed by `GET /admin/mcp-endpoint/`.

## Endpoint status

The top card shows whether the endpoint is enabled and the URL clients connect to, derived from `BASE_URL` and `MCP_ENDPOINT_PATH`.

| Control | Effect |
|---|---|
| **Enabled** | Master switch. When off, `/mcp` answers 404 to every request. |
| **Expose resources as tools** | Registers the unified `read_resource` tool alongside the MCP resources. |
| **Prefab UI** | Tool results render as interactive views in MCP Apps hosts such as VS Code or Claude Desktop, instead of plain text and JSON. Tools then stop advertising an `outputSchema`, because the view carries their structured result. |

**Prefab UI** starts at the deployment's `MCP_PREFAB_UI`, which is off unless set to `true`. Once an admin switches it, that choice wins over the variable; **Use deployment default** hands back to it. The change applies to the next MCP request, without a restart.

The page shows the path read-only; it comes from `MCP_ENDPOINT_PATH` and defaults to `/mcp`. Everything else on the page is stored with the admin configuration, so the endpoint can be turned off without a redeploy, and a change reaches every backend instance within seconds.

## Exposed tools

Tools are listed by category, derived from the tool name: `create_admin_smart-apps_` sits under SMART Apps, and so on. Each row has a toggle that writes through to `PUT /admin/mcp-endpoint/tools/:toolName`.

Which list the toggle writes to depends on the mode. With an allowlist set (`enabledTools` non-null), only listed tools are exposed and the toggle adds or removes from it. Otherwise the endpoint is in blocklist mode and the toggle maintains `disabledTools`.

The endpoint's own configuration tools ignore the toggle and stay exposed, so the switch that would undo a change is always reachable. A deployment with no saved configuration starts with an empty allowlist and exposes only those. See [Controlling exposure](../MCP_HTTP_SERVER.md#controlling-exposure).

The list also includes two tools that are not derived from routes: `search_documentation` (semantic search over the platform docs) and `read_resource` (the collapsed read path, present when **Expose resources as tools** is on).

Read-only tools are flagged as such. The page lists the full admin catalog; what a given MCP client sees is filtered again at request time by the roles on its token.

## Exposed resources

`GET` routes are also published as MCP resources: a fixed URI for a static path, an RFC 6570 template for a parameterized one. The same allowlist and blocklist govern them.

## API endpoints

<!-- generated:admin-routes /admin/mcp-endpoint -->
| Method | Path | Summary |
|---|---|---|
| `GET` | `/admin/mcp-endpoint/` | Get MCP endpoint status |
| `PATCH` | `/admin/mcp-endpoint/` | Update MCP endpoint configuration |
| `PUT` | `/admin/mcp-endpoint/tools/:toolName` | Toggle a single MCP tool |
<!-- /generated:admin-routes -->

## See also

[MCP HTTP Server](../MCP_HTTP_SERVER.md) covers the transport, OAuth discovery, audience rules and the [environment variables](../MCP_HTTP_SERVER.md#configuration).
