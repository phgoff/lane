# Lane

Native macOS visual design IDE built with Native Shell (`nsh`) and Rust (`ext/core`).

- **Verify**: `sh scripts/verify.sh` (fast: `--fast`; macOS E2E: `sh scripts/e2e-macos.sh`). Static, Oxlint, Clippy, TLA+, and theme/NSH checks are enforced automatically.
- **Isolated test realm**: `open("../App.tsx", ...)` in `tests/` runs in its own JS realm — assert against rendered `app.texts()` / `app.shows(...)` / `app.value(...)`, not imported store signals.
- **Channel safety**: Never kill or overwrite `/Applications/Lane.app` or use broad `pkill -f`. Use `sh scripts/dev-app.sh` (dev) or `sh scripts/nightly-app.sh` (Nightly).
- **Design conventions**: Read [DESIGN_RULES.md](DESIGN_RULES.md) before UI changes.
