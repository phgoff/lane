#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
sh scripts/check-tla.sh .agents/skills/verify-operation-log/model/OperationLog.tla
cargo test --locked --manifest-path ext/core/Cargo.toml -- oplog::tests recording_an_operation_preserves_the_current_project_revision race_promote_winner_can_undo_and_redo_project_and_race_metadata
