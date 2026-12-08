#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-canvas-clipboard
sh scripts/check-tla.sh "$dir/Clipboard.tla" "$dir/Clipboard.cfg"
sh scripts/check-tla.sh --expect-violation CopyIsSnapshot "$dir/Clipboard.tla" "$dir/Historical.cfg"
nsh test "$dir/clipboard.test.ts"
