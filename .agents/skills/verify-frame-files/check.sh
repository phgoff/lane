#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
sh scripts/check-tla.sh .agents/skills/verify-frame-files/model/FrameFiles.tla
cargo test --locked --manifest-path ext/core/Cargo.toml -- frame_server::tests html_export::tests
cargo test --locked --manifest-path ext/core/Cargo.toml -- schema::tests
