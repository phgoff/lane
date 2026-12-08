.PHONY: dev nightly verify e2e promote

SLUG ?=

# Fast isolated dev launch (auto-isolates per git worktree, never touches live projects or main app).
dev:
	@if [ -n "$(SLUG)" ]; then \
		sh scripts/dev-app.sh --clone "$(SLUG)"; \
	else \
		sh scripts/dev-app.sh; \
	fi

# Build, brand, and launch /Applications/Lane Nightly.app (isolated sandbox at ~/Lane-Nightly).
nightly:
	@if [ -n "$(SLUG)" ]; then \
		sh scripts/nightly-app.sh --clone "$(SLUG)"; \
	else \
		sh scripts/nightly-app.sh; \
	fi

# Full automated verification gate (static, Rust + clippy, nsh check/build, TLA+, headless tests).
verify:
	sh scripts/verify.sh

# Real macOS window Light/Dark E2E visual verification.
e2e:
	sh scripts/e2e-macos.sh

# Explicit promotion to /Applications/Lane.app (requires clean main + passing verify).
promote:
	sh scripts/promote-main.sh
