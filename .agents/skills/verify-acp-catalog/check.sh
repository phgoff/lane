#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
sh scripts/check-tla.sh .agents/skills/verify-acp-catalog/Catalog.tla
cargo test --locked --manifest-path ext/core/Cargo.toml --lib acp_catalog::tests::
