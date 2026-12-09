# Lane

Native desktop multi-agent visual design IDE for macOS, Windows, and Linux built with Rust (`ext/core`), [Native Shell (`nsh`)](https://nsh.dev/), and the Agent Client Protocol (ACP) — no Electron or Node runtime.

## Built-in ACP agents

| Agent | Command |
| --- | --- |
| Antigravity | `agy acp` |
| Claude Code | `claude-agent-acp` |
| Codex | `codex-acp` |
| Grok Build | `grok agent stdio` |
| OpenCode | `opencode acp` |
| Pi | `pi-acp` |
| Custom ACP | Any ACP CLI configured in Settings → Agents |

## Highlights

- **Native cross-platform canvas.** Renders live native webview artboards (`WKWebView` on macOS, `WebView2` on Windows, `WebKitGTK` on Linux) with GPU-cached thumbnails, continuous edge auto-pan, device chrome, and light/dark switching.
- **Race Board & Blind Arena (`⌘R` / `Ctrl+R`).** Runs Antigravity, Claude Code, Codex, Grok Build, OpenCode, Pi, or custom ACP agents side by side on the same screen and reference with live step progress, elapsed-time telemetry, Blind Arena masking, WCAG audit badges, and 1-click shareable 16:9 Race Card PNG export.
- **Native AI Assets (`generate_asset`).** Built-in xAI Grok Imagine (`grok-imagine-image-2.0` text-to-image and image-to-image editing), fal.ai, and Gemini providers with automatic cutout and trim.
- **Multi-agent squad.** Runs multiple agents across frames in parallel with live DOM element picking and canvas cursors.
- **Skill auto-discovery (`$` and `/`).** Searches project and personal `SKILL.md` directories (`.agents`, Claude, Codex, OpenCode, Grok) and injects attached skills into every ACP agent.
- **OKLCH design system and Rust audit.** Stores W3C DTCG tokens in `_system/tokens.json`, edits styles live in the inspector, and runs WCAG contrast, icon, and layout checks.
- **References and live prototypes.** Supports click-to-focus references, side-by-side compare, full-size lightbox, `data-goto` transitions, and HTML, React, or SwiftUI export.

## Install & In-App Updates

Download prebuilt releases from GitHub Releases:

- **macOS (Apple Silicon):** `Lane-<version>-macos-aarch64.tar.gz` (extracts `Lane.app`)
- **Windows (x64):** `Lane-<version>-windows-x86_64-setup.exe` (Inno Setup installer) or portable `Lane-<version>-windows-x86_64.zip`
- **Linux (x64):** `Lane-<version>-linux-x86_64.tar.gz` or `Lane-<version>-linux-x86_64.deb`

Lane includes Ed25519-signed in-app updates powered by `nsh/updater` (with binary delta patches between Stable releases). Switch between **Stable** and **Nightly** release channels anytime under **Settings → Updates**.

## Architecture & Project Layout

Lane pairs a Rust core (`ext/core`) with a TSX UI running directly on Native Shell (`nsh >= 0.9.0`, QuickJS + native AppKit / Win32 / GTK4 widgets):

- **`ext/core/`** — Native Rust library for project storage, ACP process management, loopback MCP server, AI asset generation, snapshot rendering, and WCAG/layout audits.
- **`pages/`, `components/`, `store/`, `ui/`, `desktop/`** — Reactive TSX interface, cross-platform shortcuts/menus, and platform helpers (`ui/platform.ts`).

Each Lane project is a plain folder of readable files:

```text
my-project/
├── manifest.json          # Project metadata, frames, device profiles, and canvas layout
├── design.md              # Project design guidelines shared with agents
├── _system/
│   └── tokens.json        # W3C DTCG OKLCH design tokens (light & dark)
├── pages/
│   └── *.html             # Editable screen artboards
├── _races/                # Race Board runs and Blind Arena variants
├── _refs/                 # Pinned reference images and metadata
└── assets/                # Generated and cropped visual assets
```

## Keyboard Shortcuts

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Command Palette | `⌘K` | `Ctrl+K` |
| Race Board | `⌘R` | `Ctrl+R` |
| Toggle Agent Chat | `⌘J` / `⌘\` | `Ctrl+J` / `Ctrl+\` |
| Toggle Inspector | `⇧⌘I` | `Ctrl+Shift+I` |
| Properties / Theme Tab | `⌘1` / `⌘2` | `Ctrl+1` / `Ctrl+2` |
| Fit Canvas / Reset Zoom | `⇧1` / `⌘0` | `Shift+1` / `Ctrl+0` |
| Tools (Select / Hand / Comment / Play) | `V` / `H` / `C` / `P` | `V` / `H` / `C` / `P` |
| Undo / Redo | `⌘Z` / `⇧⌘Z` | `Ctrl+Z` / `Ctrl+Shift+Z` |
| Light / Dark Mode | `⇧⌘D` | `Ctrl+Shift+D` |
| Settings | `⌘,` | `Ctrl+,` |

## MCP

Connect external MCP servers (`stdio` or `http`) in **Settings → MCP**. External coding agents can connect to Lane's built-in loopback MCP server (`list_projects`, `get_context`, `apply_changes`, `get_design_spec`, `get_design_tokens`, `get_design_screenshot`, `generate_asset`, and more).

Read [docs/PLUGINS.md](docs/PLUGINS.md) for MCP setup and the full tool list.

## Development (macOS, Windows & Linux)

### Prerequisites

- **Rust** via [`rustup`](https://rustup.rs/)
- **Native Shell (`nsh >= 0.9.0`)**:
  - macOS / Linux: `curl -fsSL https://nsh.dev/install.sh | sh`
  - Windows (PowerShell): `irm https://nsh.dev/install.ps1 | iex`
- **OS build dependencies**:
  - **macOS 14+:** Xcode Command Line Tools
  - **Windows 10+:** Visual Studio Build Tools (C++ workload) & WebView2 Runtime
  - **Linux:** GTK 4.14+ & WebKitGTK 6.0 (`sudo apt install libgtk-4-dev libwebkitgtk-6.0-dev clang`)

### Common commands

```sh
nsh run                        # launch dev app for the current OS
sh scripts/verify.sh           # static audit, Rust tests, clippy, nsh check/build, TLA+, and tests
sh scripts/e2e-macos.sh        # real macOS E2E suite and visual snapshots
nsh package --target macos     # package for macos | windows | linux
```

## License

Apache-2.0. See [LICENSE](LICENSE).
