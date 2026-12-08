#!/bin/sh
# Launches Lane in fast dev mode (nsh run) inside an isolated sandbox.
# Automatically uses <worktree>/.lane-dev when run inside a linked git worktree,
# or ~/Lane-Dev otherwise. Never touches /Applications/Lane.app or ~/Lane.
set -eu

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/sandbox-env.sh
. "$ROOT_DIR/scripts/lib/sandbox-env.sh"

SANDBOX_OVERRIDE=""
RESET=0
CLONES=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --clone)
      shift
      [ "$#" -gt 0 ] || { echo "ERROR: --clone requires a project slug" >&2; exit 2; }
      CLONES="$CLONES $1"
      ;;
    --sandbox)
      shift
      [ "$#" -gt 0 ] || { echo "ERROR: --sandbox requires a directory path" >&2; exit 2; }
      SANDBOX_OVERRIDE="$1"
      ;;
    --reset)
      RESET=1
      ;;
    -h|--help)
      echo "Usage: sh scripts/dev-app.sh [--clone <slug>]... [--sandbox <dir>] [--reset]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

sandbox_init dev "$SANDBOX_OVERRIDE" "$RESET"
for slug in $CLONES; do
  sandbox_clone_project "$slug"
done

echo "Launching Lane (Dev sandbox: $SANDBOX_ROOT)"
cd "$ROOT_DIR"
exec nsh run --target macos
