#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-frame-paint
sh scripts/check-tla.sh "$dir/Paint.tla" "$dir/Paint.cfg"
sh scripts/check-tla.sh --expect-violation NoRollback "$dir/Paint.tla" "$dir/Historical.cfg"
nsh test "$dir/paint.test.ts"
