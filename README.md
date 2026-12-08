# Lane

Native macOS multi-agent visual design IDE built with Rust, [Native Shell (`nsh`)](https://nsh.dev/), and the Agent Client Protocol (ACP).

## Built-in ACP agents

| Agent | Command |
| --- | --- |
| Grok Build | `grok agent stdio` |
| Claude Code | `claude-agent-acp` |
| Codex | `codex-acp` |
| OpenCode | `opencode acp` |
| Custom ACP | Any ACP CLI configured in Settings, Agents |

### Quickstart with Grok Build

```sh
curl -fsSL https://grok.com/product/build/install.sh | bash
grok login
```

Open Lane and choose Grok Build in Chat, Squad, or Race Board (`⌘R`). To complete an all-xAI visual design loop, add your `XAI_API_KEY` under **Settings → AI Assets → xAI Grok Imagine** (`grok-imagine-image-2.0`) for native image generation and image-to-image editing straight onto the canvas.

## Highlights

- **Native macOS canvas.** Renders live `WKWebView` artboards at 120fps with GPU-cached thumbnails, continuous edge auto-pan, device chrome, and light/dark switching.
- **Race Board & Blind Arena (`⌘R`).** Runs Grok Build, Claude Code, Codex, and OpenCode side by side on the same screen and reference with live step progress, elapsed-time telemetry, Blind Arena masking, WCAG audit badges, and 1-click shareable 16:9 Race Card PNG export.
- **Native AI Assets (`generate_asset`).** Built-in xAI Grok Imagine (`grok-imagine-image-2.0` text-to-image and image-to-image editing), fal.ai, and Gemini providers with automatic cutout and trim.
- **Multi-agent squad.** Runs multiple agents across frames in parallel with live DOM element picking and canvas cursors.
- **Skill auto-discovery (`$` and `/`).** Searches project and personal `SKILL.md` directories (`.agents`, Claude, Codex, OpenCode, Grok) and injects attached skills into every ACP agent.
- **OKLCH design system and Rust audit.** Stores W3C DTCG tokens in `_system/tokens.json`, edits styles live in the inspector, and runs WCAG contrast, icon, and layout checks.
- **References and live prototypes.** Supports click-to-focus references, side-by-side compare, full-size lightbox, `data-goto` transitions, and HTML, React, or SwiftUI export.

## MCP

Connect external MCP servers (`stdio` or `http`) in Settings, MCP. External coding agents can connect to Lane's built-in loopback MCP server (`get_context`, `apply_changes`, `get_design_spec`, `get_design_tokens`, `get_design_screenshot`).

Read [docs/PLUGINS.md](docs/PLUGINS.md) for MCP setup and the full tool list.

## Development on macOS

Requires macOS 14+, Rust (`rustup`), and `nsh` (`curl -fsSL https://nsh.dev/install.sh | sh`).

```sh
nsh run --target macos       # launch dev app
sh scripts/verify.sh         # static audit, Rust tests, clippy, nsh check, and tests
sh scripts/e2e-macos.sh      # real macOS E2E suite and visual snapshots
nsh package --target macos   # package .nsh/out/Lane.app
```

## License

Apache-2.0. See [LICENSE](LICENSE).
