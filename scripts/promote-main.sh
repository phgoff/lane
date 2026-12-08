#!/bin/sh
# Explicit promotion gate: verifies clean `main`, runs all verification gates,
# packages Lane.app, installs to /Applications/Lane.app, and relaunches.
set -eu

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" != "main" ]; then
  echo "ERROR: Promote must run from 'main' (currently on '$BRANCH'). Merge your branch first." >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "ERROR: Working tree is dirty. Commit or stash changes before promoting." >&2
  exit 1
fi

sh "$ROOT_DIR/scripts/verify.sh"
nsh package --target macos

SRC_APP="$ROOT_DIR/.nsh/out/Lane.app"
DEST_APP="/Applications/Lane.app"

pkill -x Lane 2>/dev/null || true
sleep 0.5
rm -rf "$DEST_APP"
ditto "$SRC_APP" "$DEST_APP"
open "$DEST_APP"
echo "Promoted $(git rev-parse --short HEAD) to $DEST_APP"
