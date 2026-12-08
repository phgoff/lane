#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
sh scripts/check-tla.sh .agents/skills/verify-acp-session/Session.tla
cargo test --locked --manifest-path ext/core/Cargo.toml --lib -- \
    acp::tests:: turn_journals_survive_a_process_restart \
    idle_turn_wakes_for_a_chunk_status_change_and_terminal_tail \
    cancellation_wakes_a_pending_permission_and_kills_the_child
