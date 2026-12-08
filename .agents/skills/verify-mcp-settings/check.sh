#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
sh scripts/check-tla.sh .agents/skills/verify-mcp-settings/McpDraft.tla
cargo test --locked --manifest-path ext/core/Cargo.toml --lib -- \
    mcp::tests:: resolves_standard_and_custom_adapters_and_respects_mcp_flag
nsh test tests/race-and-settings.test.tsx --filter "Settings keeps registry and storage drafts"
