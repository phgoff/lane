# Lane

Lane is a native desktop visual design IDE for macOS, Windows, and Linux. It runs on Rust (`ext/core`), [Native Shell (`nsh`)](https://nsh.dev/), and the Agent Client Protocol (ACP) without Electron or a Node runtime.

![Lane workspace showing multi-agent Squad, live Web and iOS frames, and Dark theme inspector](assets/readme-hero.png)

## Install

### One-command install

**macOS (Apple Silicon) and Linux (x64)**

```sh
curl -fsSL https://raw.githubusercontent.com/phgoff/lane/main/scripts/install.sh | sh
```

Pass `--nightly` to install the Nightly build side by side with Stable.

```sh
curl -fsSL https://raw.githubusercontent.com/phgoff/lane/main/scripts/install.sh | sh -s -- --nightly
```

**Windows (x64 PowerShell)**

```powershell
irm https://raw.githubusercontent.com/phgoff/lane/main/scripts/install.ps1 | iex
```

Pass `-Nightly` for the Nightly channel (`& ([scriptblock]::Create((irm https://raw.githubusercontent.com/phgoff/lane/main/scripts/install.ps1))) -Nightly`).

### Direct downloads and Homebrew

Prebuilt releases are published on [GitHub Releases](https://github.com/phgoff/lane/releases) with `SHA256SUMS.txt` and a generated Homebrew Cask (`lane.rb`).

- **macOS (Apple Silicon).** `Lane-<version>-macos-aarch64.dmg` or `Lane-<version>-macos-aarch64.tar.gz`. Unsigned browser downloads may need `xattr -cr /Applications/Lane.app` once before launch.
- **Windows (x64).** `Lane-<version>-windows-x86_64-setup.exe` or portable `Lane-<version>-windows-x86_64.zip`.
- **Linux (x64).** `Lane-<version>-linux-x86_64.tar.gz` or `Lane-<version>-linux-x86_64.deb`.

Lane checks for Ed25519-signed in-app updates via `nsh/updater` with binary delta patches between Stable releases. Switch between **Stable** and **Nightly** channels under **Settings → Updates**.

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

## Capabilities

- **Native cross-platform canvas.** Renders live native webview artboards (`WKWebView` on macOS, `WebView2` on Windows, `WebKitGTK` on Linux) with GPU-cached thumbnails, continuous edge auto-pan, device chrome, and light/dark switching.
- **Figma roundtrip and multi-format export.** Imports frames and tokens from Figma URLs (Auto Layout to flexbox, gradients, strokes, shadows, vector SVG paths, and image fills) or zero-token pasted Figma SVG and JSON, plus local HTML, SVG, DTCG JSON, and CSS token files. Exports standalone offline HTML prototypes (with collapsible screen switcher and light/dark review bar), pure-vector Figma-pasteable SVG, React with Tailwind v4, SwiftUI views, PNG, and design tokens (CSS, Tailwind, W3C DTCG, SwiftUI, and Figma Variables JSON).
- **Local repo sync and reusable components.** Links any Lane project to a local Git repository to pull brand tokens from CSS or JSON and export React, SwiftUI, or HTML files directly into the codebase. Saves selected canvas elements as reusable `_components/*.html` fragments and inserts them across frames.
- **Race Board and Blind Arena (`⌘R` / `Ctrl+R`).** Runs Antigravity, Claude Code, Codex, Grok Build, OpenCode, Pi, or custom ACP agents side by side on the same screen with live step progress, elapsed-time telemetry, Blind Arena masking, WCAG audit badges, and 16:9 Race Card PNG export.
- **Multi-agent squad.** Runs multiple agents across frames in parallel with live DOM element picking, inline text editing, and canvas cursors.
- **Native AI assets (`generate_asset`).** Built-in xAI Grok Imagine (`grok-imagine-image-2.0` text-to-image and image-to-image editing), fal.ai, and Gemini providers with automatic cutout and trim.
- **Skill auto-discovery (`$` and `/`).** Searches project and personal `SKILL.md` directories (`.agents`, Claude, Codex, OpenCode, Grok) and injects attached skills into every ACP agent.
- **OKLCH design system and Rust audit.** Stores W3C DTCG tokens in `_system/tokens.json`, edits styles live in the inspector, and runs WCAG contrast, icon, and layout checks.
- **Durable SQLite state.** Stores chat history in `~/.config/lane/state.db` (WAL mode) with incremental writes and FTS5 search.

## Architecture and project layout

Lane pairs a Rust core (`ext/core`) with a TSX UI running on Native Shell (`nsh >= 0.9.0`, QuickJS with native AppKit, Win32, and GTK4 widgets).

- **`ext/core/`** contains project storage, SQLite chat state, ACP process management, loopback MCP server, Figma and code import/export, AI asset generation, snapshot rendering, and WCAG/layout audits.
- **`pages/`, `components/`, `store/`, `ui/`, `desktop/`** contain the reactive TSX interface, cross-platform shortcuts and menus, and OS adapters (`ui/platform.ts`).

Each Lane project is a plain folder of readable files:

```text
my-project/
├── manifest.json          # Project metadata, frames, device profiles, and canvas layout
├── design.md              # Project design guidelines shared with agents
├── _system/
│   └── tokens.json        # W3C DTCG OKLCH design tokens (light and dark)
├── pages/
│   └── *.html             # Editable screen artboards
├── _races/                # Race Board runs and Blind Arena variants
├── _refs/                 # Pinned reference images and metadata
└── assets/                # Generated, imported, and cropped visual assets
```

## MCP

Connect external MCP servers (`stdio` or `http`) in **Settings → MCP**. External coding agents can connect to Lane's built-in loopback MCP server (`list_projects`, `get_context`, `apply_changes`, `get_design_spec`, `get_design_tokens`, `get_design_screenshot`, `generate_asset`, and more).

Read [docs/PLUGINS.md](docs/PLUGINS.md) for MCP setup and the full tool list.

## Development (macOS, Windows, and Linux)

### Prerequisites

- **Rust** via [`rustup`](https://rustup.rs/)
- **Native Shell (`nsh >= 0.9.0`)**
  - macOS and Linux: `curl -fsSL https://nsh.dev/install.sh | sh`
  - Windows (PowerShell): `irm https://nsh.dev/install.ps1 | iex`
- **OS build dependencies**
  - macOS 14 or newer: Xcode Command Line Tools
  - Windows 10 or newer: Visual Studio Build Tools (C++ workload) and WebView2 Runtime
  - Linux: GTK 4.14+ and WebKitGTK 6.0 (`sudo apt install libgtk-4-dev libwebkitgtk-6.0-dev clang`)

### Common commands

```sh
nsh run                        # launch dev app for the current OS
sh scripts/verify.sh           # static audit, Rust tests, clippy, nsh check/build, TLA+, and tests
sh scripts/e2e-macos.sh        # real macOS E2E suite and visual snapshots
nsh package --target macos     # package for macos | windows | linux
```

## License

Apache-2.0. See [LICENSE](LICENSE).
