#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-shared-system
sh scripts/check-tla.sh "$dir/SharedSystem.tla" "$dir/SharedSystem.cfg"
sh scripts/check-tla.sh --expect-violation AuditHonorsSharedSafeAreaVariables "$dir/SharedSystem.tla" "$dir/Historical.cfg"
for filter in kits::tests studio::tests audit::tests dtcg::tests checkpoints::tests \
    palette_derive_respects_agent_lock_and_updates_one_theme \
    apply_changes_batches_files_and_tokens_with_revision_audit_and_undo
do
    cargo test --locked --manifest-path ext/core/Cargo.toml --lib "$filter"
done
