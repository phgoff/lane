#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-canvas-gestures
sh scripts/check-tla.sh "$dir/Gesture.tla" "$dir/Gesture.cfg"
sh scripts/check-tla.sh --expect-violation StationaryNeighbour "$dir/Gesture.tla" "$dir/Historical.cfg"
nsh test tests/workspace-canvas.test.tsx --filter 'moving a frame beyond the left bound keeps its neighbour stationary'
nsh test tests/chat-turn-lock.test.tsx --filter 'canvas mutations wait for the project agent turn to finish'
nsh test tests/inspector-reviews.test.tsx --filter 'reference resize handles have a screen-sized hit area'
