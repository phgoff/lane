#!/usr/bin/env bash
set -euo pipefail

REPO="${LANE_REPO:-phgoff/lane}"
NIGHTLY=0
INSTALL_DIR=""
TMP_DIR=""
STAGE_PATH=""

usage() {
  cat <<'EOF'
Install Lane on macOS (arm64) or Linux (x86_64).

Usage:
  install.sh [--nightly] [--dir <path>]

Options:
  --nightly       Install the rolling Nightly prerelease instead of Stable
  --dir <path>    Override install directory
                  (macOS default: /Applications;
                   Linux default: ~/.local/share/lane or ~/.local/share/lane-nightly)
  -h, --help      Show this help message
EOF
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

cleanup() {
  if [ -n "${STAGE_PATH:-}" ] && [ -e "$STAGE_PATH" ]; then
    rm -rf "$STAGE_PATH"
  fi
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

while [ "$#" -gt 0 ]; do
  case "$1" in
    --nightly)
      NIGHTLY=1
      ;;
    --dir)
      shift
      [ "$#" -gt 0 ] && [ -n "$1" ] || die "--dir requires a directory path"
      INSTALL_DIR="$1"
      ;;
    --dir=*)
      INSTALL_DIR="${1#--dir=}"
      [ -n "$INSTALL_DIR" ] || die "--dir requires a directory path"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1 (run with --help for usage)"
      ;;
  esac
  shift
done

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    case "$ARCH" in
      arm64|aarch64)
        PLATFORM="macos-aarch64"
        ;;
      x86_64)
        if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
          PLATFORM="macos-aarch64"
        else
          die "Unsupported macOS architecture: $ARCH (Apple Silicon arm64 required)"
        fi
        ;;
      *)
        die "Unsupported macOS architecture: $ARCH (Apple Silicon arm64 required)"
        ;;
    esac
    ;;
  Linux)
    case "$ARCH" in
      x86_64|amd64)
        PLATFORM="linux-x86_64"
        ;;
      *)
        die "Unsupported Linux architecture: $ARCH (x86_64 required)"
        ;;
    esac
    ;;
  *)
    die "Unsupported operating system: $OS (supported: macOS arm64, Linux x86_64)"
    ;;
esac

need_cmd curl
need_cmd tar

if [ -n "${LANE_MANIFEST_URL:-}" ]; then
  MANIFEST_URL="$LANE_MANIFEST_URL"
elif [ "$NIGHTLY" -eq 1 ]; then
  MANIFEST_URL="https://github.com/${REPO}/releases/download/nightly/latest.json"
else
  MANIFEST_URL="https://github.com/${REPO}/releases/latest/download/latest.json"
fi

json_get() {
  local file="$1"
  shift

  if command -v jq >/dev/null 2>&1; then
    if [ "$#" -eq 1 ]; then
      jq -er --arg k1 "$1" '.[$k1]' "$file"
    else
      jq -er --arg k1 "$1" --arg k2 "$2" --arg k3 "$3" '.[$k1][$k2][$k3]' "$file"
    fi
    return
  fi

  # Prefer macOS built-in plutil to avoid triggering Xcode CLT stub on /usr/bin/python3.
  if [ "$OS" = "Darwin" ] && command -v plutil >/dev/null 2>&1; then
    local key_path
    key_path="$(IFS=.; printf '%s' "$*")"
    plutil -extract "$key_path" raw -o - "$file"
    return
  fi

  if command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$@" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
cur = data
for part in sys.argv[2:]:
    cur = cur[part]
if not isinstance(cur, str) or not cur:
    sys.exit(1)
print(cur)
PY
    return
  fi

  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      let cur = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      for (const k of process.argv.slice(2)) cur = cur[k];
      if (typeof cur !== "string" || !cur) process.exit(1);
      process.stdout.write(cur + "\n");
    ' "$file" "$@"
    return
  fi

  die "No JSON parser found (need jq, python3, node, or macOS plutil)"
}

sha256_file() {
  local path="$1"
  if [ "$OS" = "Darwin" ]; then
    need_cmd shasum
    shasum -a 256 "$path" | awk '{print tolower($1)}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$path" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$path" | awk '{print tolower($1)}'
  else
    die "Neither sha256sum nor shasum is installed"
  fi
}

TMP_DIR="$(mktemp -d)"
MANIFEST_FILE="$TMP_DIR/latest.json"
EXTRACT_DIR="$TMP_DIR/extract"
mkdir -p "$EXTRACT_DIR"

CHANNEL_LABEL="stable"
[ "$NIGHTLY" -eq 1 ] && CHANNEL_LABEL="nightly"

printf 'Fetching Lane (%s) manifest...\n' "$CHANNEL_LABEL"
case "$MANIFEST_URL" in
  file://*)
    curl -fsSL "$MANIFEST_URL" -o "$MANIFEST_FILE" \
      || die "Failed to fetch release manifest from $MANIFEST_URL"
    ;;
  *)
    curl_exit=0
    http_code="$(curl -sSL -o "$MANIFEST_FILE" -w '%{http_code}' "$MANIFEST_URL")" || curl_exit=$?
    if [ "$http_code" = "404" ] && [ "$NIGHTLY" -eq 0 ]; then
      printf 'error: No Stable release is published yet. Run with --nightly to install the latest Nightly build:\n' >&2
      printf '  curl -fsSL https://raw.githubusercontent.com/%s/main/scripts/install.sh | sh -s -- --nightly\n' "$REPO" >&2
      exit 1
    fi
    if [ "$curl_exit" -ne 0 ]; then
      if [ -n "$http_code" ] && [ "$http_code" != "000" ]; then
        die "Failed to fetch release manifest from $MANIFEST_URL (HTTP $http_code)"
      fi
      die "Failed to fetch release manifest from $MANIFEST_URL"
    fi
    if [ "$http_code" != "200" ]; then
      die "Failed to fetch release manifest from $MANIFEST_URL (HTTP $http_code)"
    fi
    ;;
esac

VERSION="$(json_get "$MANIFEST_FILE" version)" \
  || die "Manifest missing version field"
ASSET_URL="$(json_get "$MANIFEST_FILE" platforms "$PLATFORM" url)" \
  || die "Manifest missing download URL for $PLATFORM"
EXPECTED_SHA256="$(json_get "$MANIFEST_FILE" platforms "$PLATFORM" sha256 | tr '[:upper:]' '[:lower:]')" \
  || die "Manifest missing sha256 for $PLATFORM"

if ! printf '%s' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
  die "Manifest sha256 for $PLATFORM is malformed: $EXPECTED_SHA256"
fi

ARCHIVE_FILE="$TMP_DIR/lane-${VERSION}-${PLATFORM}.tar.gz"
printf 'Downloading Lane %s (%s)...\n' "$VERSION" "$PLATFORM"
if [ -t 2 ]; then
  curl -fSL --progress-bar "$ASSET_URL" -o "$ARCHIVE_FILE" \
    || die "Failed to download $ASSET_URL"
else
  curl -fsSL "$ASSET_URL" -o "$ARCHIVE_FILE" \
    || die "Failed to download $ASSET_URL"
fi

ACTUAL_SHA256="$(sha256_file "$ARCHIVE_FILE")"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  die "SHA256 mismatch! expected=${EXPECTED_SHA256} actual=${ACTUAL_SHA256}"
fi
printf 'Verified SHA256: %s\n' "$ACTUAL_SHA256"

tar -xzf "$ARCHIVE_FILE" -C "$EXTRACT_DIR"

if [ "$OS" = "Darwin" ]; then
  APP_NAME="Lane.app"
  [ "$NIGHTLY" -eq 1 ] && APP_NAME="Lane Nightly.app"

  if [ -z "$INSTALL_DIR" ]; then
    INSTALL_DIR="/Applications"
  elif [ "$INSTALL_DIR" != "/" ]; then
    INSTALL_DIR="${INSTALL_DIR%/}"
  fi

  case "$INSTALL_DIR" in
    *.app)
      APP_NAME="$(basename "$INSTALL_DIR")"
      INSTALL_DIR="$(dirname "$INSTALL_DIR")"
      ;;
  esac

  mkdir -p "$INSTALL_DIR" 2>/dev/null || true
  [ -d "$INSTALL_DIR" ] && [ -w "$INSTALL_DIR" ] \
    || die "Cannot write to $INSTALL_DIR. Re-run with --dir \"\$HOME/Applications\" or sudo."

  SRC_APP="$EXTRACT_DIR/Lane.app"
  if [ ! -d "$SRC_APP" ]; then
    SRC_APP="$(find "$EXTRACT_DIR" -maxdepth 2 -type d -name '*.app' | head -n 1)"
  fi
  [ -n "$SRC_APP" ] && [ -d "$SRC_APP" ] || die "Expected Lane.app inside archive"

  DEST_APP="$INSTALL_DIR/$APP_NAME"
  STAGE_PATH="$INSTALL_DIR/.${APP_NAME}.new.$$"
  BACKUP_PATH="$INSTALL_DIR/.${APP_NAME}.old.$$"

  ditto "$SRC_APP" "$STAGE_PATH"
  xattr -dr com.apple.quarantine "$STAGE_PATH" 2>/dev/null || true

  if [ -e "$DEST_APP" ]; then
    mv "$DEST_APP" "$BACKUP_PATH"
  fi
  if mv "$STAGE_PATH" "$DEST_APP"; then
    STAGE_PATH=""
    rm -rf "$BACKUP_PATH"
  else
    [ -e "$BACKUP_PATH" ] && mv "$BACKUP_PATH" "$DEST_APP" || true
    die "Failed to move staged app into $DEST_APP"
  fi

  xattr -dr com.apple.quarantine "$DEST_APP" 2>/dev/null || true

  printf '\nInstalled Lane %s to %s\n' "$VERSION" "$DEST_APP"
  printf 'Launch: open "%s"\n' "$DEST_APP"
else
  DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
  if [ "$NIGHTLY" -eq 1 ]; then
    DEFAULT_DIR="$DATA_HOME/lane-nightly"
    BIN_NAME="lane-nightly"
    DISPLAY_NAME="Lane Nightly"
    DESKTOP_NAME="lane-nightly.desktop"
  else
    DEFAULT_DIR="$DATA_HOME/lane"
    BIN_NAME="lane"
    DISPLAY_NAME="Lane"
    DESKTOP_NAME="lane.desktop"
  fi

  INSTALL_DIR="${INSTALL_DIR:-$DEFAULT_DIR}"
  [ "$INSTALL_DIR" != "/" ] && INSTALL_DIR="${INSTALL_DIR%/}"

  shopt -s dotglob nullglob
  entries=("$EXTRACT_DIR"/*)
  shopt -u dotglob nullglob
  if [ "${#entries[@]}" -eq 1 ] && [ -d "${entries[0]}" ]; then
    SRC_DIR="${entries[0]}"
  else
    SRC_DIR="$EXTRACT_DIR"
  fi

  PARENT_DIR="$(dirname "$INSTALL_DIR")"
  mkdir -p "$PARENT_DIR"
  [ -w "$PARENT_DIR" ] || die "Cannot write to $PARENT_DIR"

  STAGE_PATH="$PARENT_DIR/.$(basename "$INSTALL_DIR").new.$$"
  BACKUP_PATH="$PARENT_DIR/.$(basename "$INSTALL_DIR").old.$$"
  cp -a "$SRC_DIR" "$STAGE_PATH"

  REL_BIN=""
  for candidate in "lane" "Lane" "bin/lane" "bin/Lane"; do
    if [ -f "$STAGE_PATH/$candidate" ]; then
      REL_BIN="$candidate"
      break
    fi
  done
  if [ -z "$REL_BIN" ]; then
    FOUND_BIN="$(find "$STAGE_PATH" -maxdepth 3 -type f -perm -u+x -iname 'lane' | head -n 1 || true)"
    if [ -z "$FOUND_BIN" ]; then
      FOUND_BIN="$(find "$STAGE_PATH" -maxdepth 3 -type f -perm -u+x ! -name '*.so*' ! -name '*.sh' | head -n 1 || true)"
    fi
    [ -n "$FOUND_BIN" ] || die "Could not locate Lane executable inside archive"
    REL_BIN="${FOUND_BIN#"$STAGE_PATH"/}"
  fi

  if [ -e "$INSTALL_DIR" ]; then
    mv "$INSTALL_DIR" "$BACKUP_PATH"
  fi
  if mv "$STAGE_PATH" "$INSTALL_DIR"; then
    STAGE_PATH=""
    rm -rf "$BACKUP_PATH"
  else
    [ -e "$BACKUP_PATH" ] && mv "$BACKUP_PATH" "$INSTALL_DIR" || true
    die "Failed to move staged directory into $INSTALL_DIR"
  fi

  BIN_PATH="$INSTALL_DIR/$REL_BIN"
  chmod +x "$BIN_PATH"

  BIN_DIR="$HOME/.local/bin"
  BIN_LINK="$BIN_DIR/$BIN_NAME"
  mkdir -p "$BIN_DIR"
  ln -s "$BIN_PATH" "${BIN_LINK}.tmp.$$"
  mv -f "${BIN_LINK}.tmp.$$" "$BIN_LINK"

  ICON_VALUE="lane"
  FOUND_ICON="$(find "$INSTALL_DIR" -maxdepth 3 -type f \( -name '*.png' -o -name '*.svg' \) | head -n 1 || true)"
  [ -n "$FOUND_ICON" ] && ICON_VALUE="$FOUND_ICON"

  APPS_DIR="$DATA_HOME/applications"
  DESKTOP_FILE="$APPS_DIR/$DESKTOP_NAME"
  mkdir -p "$APPS_DIR"
  cat > "${DESKTOP_FILE}.tmp.$$" <<EOF
[Desktop Entry]
Type=Application
Name=${DISPLAY_NAME}
Comment=Native desktop multi-agent visual design IDE
Exec=${BIN_LINK} %U
Icon=${ICON_VALUE}
Terminal=false
Categories=Development;Graphics;IDE;
StartupWMClass=Lane
EOF
  mv -f "${DESKTOP_FILE}.tmp.$$" "$DESKTOP_FILE"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPS_DIR" 2>/dev/null || true
  fi

  printf '\nInstalled %s %s to %s\n' "$DISPLAY_NAME" "$VERSION" "$INSTALL_DIR"
  printf 'Symlink: %s -> %s\n' "$BIN_LINK" "$BIN_PATH"
  printf 'Desktop entry: %s\n' "$DESKTOP_FILE"
  printf 'Launch: %s\n' "$BIN_NAME"
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) ;;
    *)
      printf 'Note: add %s to your PATH (e.g. export PATH="%s:$PATH").\n' "$BIN_DIR" "$BIN_DIR"
      ;;
  esac
fi
