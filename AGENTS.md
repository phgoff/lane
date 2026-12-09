# Lane

Native desktop (macOS, Windows, Linux) visual design IDE built with Native Shell (`nsh >= 0.9.0`) and Rust (`ext/core`).

- **NSH runtime**: TSX runs in Native Shell (QuickJS + native AppKit/Win32/GTK4 widgets — no Node/DOM/`node_modules`). Import from `"nsh"`, `"nsh/base"`, `"nsh/desktop"`, `"nsh/updater"`, and `"lane/core"` (`ext/core`). Inspect `.nsh/types/nsh/*.d.ts` before guessing APIs, never destructure component `props`, and guard OS-specific code via `ui/platform.ts` (`platform.os`) and `#[cfg(target_os = ...)]`.
- **Verify**: `sh scripts/verify.sh` (fast: `--fast`; macOS E2E: `sh scripts/e2e-macos.sh`). Static, Oxlint, Clippy, TLA+, and theme/NSH checks are enforced automatically.
- **Isolated test realm**: `open("../App.tsx", ...)` in `tests/` runs in its own JS realm — assert against rendered `app.texts()` / `app.shows(...)` / `app.value(...)`, not imported store signals.
- **Channel safety**: Never kill or overwrite `/Applications/Lane.app` or use broad `pkill -f`. Use `sh scripts/dev-app.sh` (dev) or `sh scripts/nightly-app.sh` (Nightly).
- **Design conventions**: Read [DESIGN_RULES.md](DESIGN_RULES.md) before UI changes.
