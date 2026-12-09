# Lane MCP guide

Lane speaks standard Model Context Protocol (MCP) in both directions. Connect external MCP servers to your design agents, or connect external coding agents to Lane's built-in loopback MCP server.

## 1. Connect external MCP servers

Open Settings, MCP to register any standard `stdio` or `http` MCP server. Lane forwards enabled servers to every ACP agent during Chat, Squad, and Race Board turns.

- **`stdio`.** Runs a local command (`command`, optional `args`, optional `env`) speaking JSON-RPC 2.0 over stdin and stdout.
- **`http`.** Connects to a Streamable HTTP MCP endpoint (`http://` or `https://`).

Minimal `stdio` server entry:

```json
{
  "id": "my-mcp-server",
  "name": "My MCP Server",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-example"]
}
```

## 2. Connect coding agents to Lane's built-in MCP server

While running, Lane serves a stateless Streamable HTTP MCP server on loopback (`127.0.0.1`):

- **Workspace-wide.** `http://127.0.0.1:<port>/mcp`. Pass `project: "<slug>"` when multiple projects exist.
- **Project-scoped.** `http://127.0.0.1:<port>/mcp/<project-slug>`.

### Runtime discovery and health check

- **Fixed port.** Set `LANE_PORT=43115` before launch to bind a predictable port, or copy the active URL in Settings, MCP. Lane falls back to an ephemeral port if that port is occupied.
- **Discovery file.** On startup, Lane writes `lane.json` with `0600` permissions containing `{ app, pid, host, port, origin, mcpUrl, updatedAt }`.
- **Health check.** Run `curl -fsS http://127.0.0.1:<port>/healthz` to return `{"ok":true,"app":"lane","pid":...,"port":...}`.

### Client snippets

Grok Build MCP config:

```json
{
  "mcpServers": {
    "lane": { "type": "http", "url": "http://127.0.0.1:43115/mcp" }
  }
}
```

Claude Code:

```sh
claude mcp add --transport http lane "http://127.0.0.1:43115/mcp"
```

Codex:

```sh
codex mcp add lane --url "http://127.0.0.1:43115/mcp"
```

### Built-in MCP tools

| Tool | Purpose |
| --- | --- |
| `list_projects` | Lists projects, slugs, frame IDs, device profiles, dimensions, and review statuses. |
| `get_context` | Reads project `revision`, `design.md`, optional frame HTML (`frames`), and token roles (`includeTokens`). |
| `apply_changes` | Atomically updates frames (`files`), `_system/tokens.json` (`tokensPatch`), or `design.md` (`designMd`) with `expectedRevision`. |
| `get_design_spec` | Returns expanded HTML, stylesheets, tokens, comments, and checklist for `frameId` (`html-css`, `react-tailwind`, `swiftui`, `nsh`). |
| `get_design_tokens` | Exports project tokens in `css`, `tailwind`, `swiftui`, or `dtcg` format. |
| `get_design_screenshot` | Captures a PNG screenshot of `frameId` in `light` or `dark` theme with viewport metadata and `revision`. |
| `crop_reference_asset` | Crops an image from `references/`, `assets/`, or an allowlisted directory into `assets/<out_name>` with optional `cutout`, `trim`, and `pad`. |
| `extract_reference_palette` | Samples a reference image (`source_path`) for canvas, surface, text, and accent colors and infers `light` or `dark` theme. |
| `compile_asset_prompt` | Compiles an asset prompt offline from project tokens, guidelines, and optional `source_path`. |
| `generate_asset` | Generates an image asset using the provider configured in Settings, AI Assets and saves it to `assets/`. |

## 3. Local asset allowlist

Lane does not read arbitrary filesystem paths. If a local MCP server returns local raster image paths (`png`, `jpg`, `jpeg`, `webp`, `gif`) to render in Chat or pass into `crop_reference_asset`, allowlist those directories with the `LANE_ALLOWED_ASSET_ROOTS` environment variable using your OS path-list separator (`:` on macOS/Linux, `;` on Windows):

```sh
# macOS / Linux (colon-separated)
export LANE_ALLOWED_ASSET_ROOTS="$HOME/DesignAssets/references:$HOME/DesignAssets/generated"
```

```powershell
# Windows PowerShell (semicolon-separated)
$env:LANE_ALLOWED_ASSET_ROOTS = "$HOME\DesignAssets\references;$HOME\DesignAssets\generated"
```
