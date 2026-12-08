#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-live-preview
sh scripts/check-tla.sh "$dir/LivePreview.tla" "$dir/LivePreview.cfg"
sh scripts/check-tla.sh --expect-violation NoWhiteFlashWhenCached "$dir/LivePreview.tla" "$dir/Historical.cfg"
nsh test "$dir/live-preview.test.ts"
