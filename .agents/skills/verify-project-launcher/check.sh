#!/bin/sh
set -eu
dir=.agents/skills/verify-project-launcher
sh scripts/check-tla.sh "$dir/ProjectLauncher.tla"
sh scripts/check-tla.sh --expect-violation UniqueProjects "$dir/ProjectLauncher.tla" "$dir/SameName.cfg"
sh scripts/check-tla.sh --expect-violation FailedWriteStaysInLauncher "$dir/ProjectLauncher.tla" "$dir/FailedCreate.cfg"
nsh test tests/workspace-canvas.test.tsx --filter 'project storage'
