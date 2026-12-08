#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-workspace-navigation
sh scripts/check-tla.sh "$dir/Workspace.tla" "$dir/Workspace.cfg"
sh scripts/check-tla.sh --expect-violation VisibleSelection "$dir/Workspace.tla" "$dir/Historical.cfg"
sh scripts/check-tla.sh "$dir/ProjectTabs.tla" "$dir/ProjectTabs.cfg"
nsh test tests/workspace-canvas.test.tsx --filter 'Back in flow restores the page and frame after a cross-page link'
nsh test tests/inspector-reviews.test.tsx --filter 'workspace inspector'
nsh test tests/workspace-canvas.test.tsx --filter 'opened project tabs'
