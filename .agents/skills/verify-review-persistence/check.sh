#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
sh scripts/check-tla.sh .agents/skills/verify-review-persistence/model/ReviewPersistence.tla
cargo test --locked --manifest-path ext/core/Cargo.toml -- comments::tests references::tests concurrent_review_writes_preserve_acknowledged_replies
