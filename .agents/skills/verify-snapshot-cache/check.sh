#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
sh scripts/check-tla.sh .agents/skills/verify-snapshot-cache/model/SnapshotCache.tla
cargo test --locked --manifest-path ext/core/Cargo.toml -- snapshots::tests loopback_serves_immutable_thumbnails_and_rejects_traversal
dir=.agents/skills/verify-snapshot-cache
sh scripts/check-tla.sh "$dir/model/CaptureQueue.tla"
sh scripts/check-tla.sh --expect-violation PendingOrCaptured "$dir/model/CaptureQueue.tla" "$dir/model/DropWhileBusy.cfg"
nsh test "$dir/queue.test.ts"
