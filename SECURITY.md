# Security Policy

## Supported versions

| Channel | Supported |
| --- | --- |
| Latest Stable release | Yes |
| Current Nightly build | Yes |
| Older releases | No |

## Reporting a vulnerability

Do not open a public GitHub issue for security bugs.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/phgoff/lane/security/advisories/new). Include:

- Affected version, release channel, OS, and architecture
- Steps to reproduce or a minimal proof of concept
- Expected security impact and any suggested mitigation

Reports are reviewed privately, and fixes are coordinated in the advisory thread before public disclosure.

## Security boundaries

Users should understand Lane's local trust model:

- **Local ACP agents.** Lane spawns user-configured local ACP CLIs (such as `agy acp`, `claude-agent-acp`, `codex-acp`, `grok agent stdio`, `opencode acp`, `pi-acp`, or custom commands) with your user account permissions. Only configure agents and MCP servers you trust.
- **Loopback MCP server.** Lane's built-in MCP server binds to `127.0.0.1` only and does not listen on external network interfaces. Any local process running under your account can reach loopback ports.
- **Imported and exported HTML/SVG.** Imported SVG and HTML files are sanitized on ingest. Exported standalone HTML prototypes run under a strict offline Content Security Policy (`default-src 'none'`).
- **Signed updates and checksums.** In-app updates via `nsh/updater` verify Ed25519 signatures before applying updates. Release installers verify SHA256 hashes against the published release manifest (`latest.json`).
- **Local state.** Project files stay in plain folders, and chat history is stored locally in `~/.config/lane/state.db`.
