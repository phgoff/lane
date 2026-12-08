#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
sh scripts/check-tla.sh .agents/skills/verify-agent-approval/Approval.tla
cargo test --locked --manifest-path ext/core/Cargo.toml --lib -- \
    a_permission_accepts_only_the_first_live_response \
    answering_a_question_keeps_an_overlapping_permission_pending \
    cancellation_wakes_a_pending_permission_and_kills_the_child \
    permission_policy_allows_shared_system_when_auto_approve_on \
    replies_with_the_permission_option_id_supplied_by_the_agent \
    mock_acp_handshake_and_permission_escalation_round_trip
