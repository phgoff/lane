# Lane

Native desktop (macOS, Windows, Linux) visual design IDE built with Native Shell (`nsh >= 0.9.0`) and Rust (`ext/core`).

- **NSH runtime**: TSX runs in Native Shell (QuickJS with native AppKit, Win32, and GTK4 widgets; no Node, DOM, or `node_modules`). Import from `"nsh"`, `"nsh/base"`, `"nsh/desktop"`, `"nsh/updater"`, and `"lane/core"` (`ext/core`). Inspect `.nsh/types/nsh/*.d.ts` before guessing APIs, never destructure component `props`, and guard OS-specific code via `ui/platform.ts` (`platform.os`) and `#[cfg(target_os = ...)]`.
- **Verify**: `sh scripts/verify.sh` (fast: `--fast`; macOS E2E: `sh scripts/e2e-macos.sh`). Static, Oxlint, Clippy, TLA+, and theme or NSH checks run on every pass.
- **Isolated test realm**: `open("../App.tsx", ...)` in `tests/` runs in its own JS realm. Assert against rendered `app.texts()`, `app.shows(...)`, and `app.value(...)`, not imported store signals.
- **Channel safety**: Never kill or overwrite `/Applications/Lane.app` or use broad `pkill -f`. Use `sh scripts/dev-app.sh` (dev) or `sh scripts/nightly-app.sh` (Nightly).
- **Design conventions**: Read [DESIGN_RULES.md](DESIGN_RULES.md) before UI changes.
- **Pull requests**: Use Conventional Commit titles in plain language, such as `fix(canvas): keep zoom smooth on large projects`. Describe the problem, the change, and what you verified. GitHub uses the PR title in release notes and as the squash commit subject.
