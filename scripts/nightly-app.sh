#!/bin/sh
# Packages, brands, signs, installs, and launches /Applications/Lane Nightly.app
# with its own bundle ID, executable name, obsidian icon, and LSEnvironment sandbox
# (~/Lane-Nightly). Never kills or modifies /Applications/Lane.app.
set -eu

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/sandbox-env.sh
. "$ROOT_DIR/scripts/lib/sandbox-env.sh"

SANDBOX_OVERRIDE=""
RESET=0
OPEN_APP=1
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
    --no-open)
      OPEN_APP=0
      ;;
    -h|--help)
      echo "Usage: sh scripts/nightly-app.sh [--clone <slug>]... [--sandbox <dir>] [--reset] [--no-open]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

sandbox_init nightly "$SANDBOX_OVERRIDE" "$RESET"
for slug in $CLONES; do
  sandbox_clone_project "$slug"
done

cd "$ROOT_DIR"
nsh package --target macos

SRC_APP="$ROOT_DIR/.nsh/out/Lane.app"
STAGE_APP="$ROOT_DIR/.nsh/out/Lane Nightly.app"
DEST_APP="/Applications/Lane Nightly.app"

rm -rf "$STAGE_APP"
ditto "$SRC_APP" "$STAGE_APP"

# Distinct executable name guarantees pkill -x LaneNightly can never touch main Lane.
mv "$STAGE_APP/Contents/MacOS/Lane" "$STAGE_APP/Contents/MacOS/LaneNightly"

# Build AppIcon.icns from assets/icon-nightly.png when present.
if [ -f "$ROOT_DIR/assets/icon-nightly.png" ]; then
  ICONSET_TMP="$(mktemp -d /tmp/lane-nightly-icon.XXXXXX)"
  trap 'rm -rf "$ICONSET_TMP"' EXIT
  ICONSET="$ICONSET_TMP/AppIcon.iconset"
  mkdir -p "$ICONSET"
  for spec in \
    "16 icon_16x16.png" \
    "32 icon_16x16@2x.png" \
    "32 icon_32x32.png" \
    "64 icon_32x32@2x.png" \
    "128 icon_128x128.png" \
    "256 icon_128x128@2x.png" \
    "256 icon_256x256.png" \
    "512 icon_256x256@2x.png" \
    "512 icon_512x512.png" \
    "1024 icon_512x512@2x.png"; do
    set -- $spec
    sips -z "$1" "$1" "$ROOT_DIR/assets/icon-nightly.png" --out "$ICONSET/$2" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$STAGE_APP/Contents/Resources/AppIcon.icns"
fi

# Patch Info.plist with Nightly bundle metadata and LSEnvironment so Spotlight/Dock
# launches stay 100% sandboxed away from ~/Lane and ~/.config/lane.
PLIST="$STAGE_APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier dev.lane.app.nightly" "$PLIST"
/usr/libexec/PlistBuddy -c "Set :CFBundleName Lane Nightly" "$PLIST"
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName Lane Nightly" "$PLIST"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable LaneNightly" "$PLIST"
/usr/libexec/PlistBuddy -c "Delete :LSEnvironment" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :LSEnvironment dict" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :LSEnvironment:LANE_CONFIG_DIR string $LANE_CONFIG_DIR" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :LSEnvironment:LANE_RUNTIME_DIR string $LANE_RUNTIME_DIR" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :LSEnvironment:LANE_PROJECTS_DIR string $LANE_PROJECTS_DIR" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :LSEnvironment:LANE_ASSETS_DIR string $LANE_ASSETS_DIR" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :LSEnvironment:LANE_CACHE_DIR string $LANE_CACHE_DIR" "$PLIST"

codesign --force --deep --sign - "$STAGE_APP" >/dev/null 2>&1 || true

# Stop only the Nightly binary; never touch /Applications/Lane.app.
pkill -x LaneNightly 2>/dev/null || true
sleep 0.4
rm -rf "$DEST_APP"
ditto "$STAGE_APP" "$DEST_APP"
echo "Installed $DEST_APP (sandbox: $SANDBOX_ROOT)"

if [ "$OPEN_APP" = "1" ]; then
  open "$DEST_APP"
fi
