#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
sh scripts/check-tla.sh .agents/skills/verify-project-history/model/RaceHistory.tla
cargo test --locked --manifest-path ext/core/Cargo.toml -- checkpoints::tests race::tests
