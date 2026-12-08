#!/bin/sh
# Shared worktree-aware sandbox environment for Lane dev & Nightly runs.
# Source this file from scripts/dev-app.sh or scripts/nightly-app.sh.

sandbox_detect_worktree_root() {
  dir="${1:-$(pwd)}"
  while [ "$dir" != "/" ]; do
    if [ -f "$dir/.git" ]; then
      gitdir="$(sed -n 's/^gitdir:[[:space:]]*//p' "$dir/.git" | head -n 1)"
      case "$gitdir" in
        */worktrees/*)
          printf '%s\n' "$dir"
          return 0
          ;;
      esac
      return 1
    elif [ -d "$dir/.git" ]; then
      return 1
    fi
    dir="$(dirname "$dir")"
  done
  return 1
}

sandbox_init() {
  mode="${1:-dev}"
  override_dir="${2:-}"
  reset_flag="${3:-0}"

  if [ -n "$override_dir" ]; then
    SANDBOX_ROOT="$override_dir"
  elif [ -n "${LANE_SANDBOX_DIR:-}" ]; then
    SANDBOX_ROOT="$LANE_SANDBOX_DIR"
  elif [ "$mode" = "nightly" ]; then
    SANDBOX_ROOT="$HOME/Lane-Nightly"
  elif wt_root="$(sandbox_detect_worktree_root "$ROOT_DIR")"; then
    SANDBOX_ROOT="$wt_root/.lane-dev"
  else
    SANDBOX_ROOT="$HOME/Lane-Dev"
  fi

  if [ "$reset_flag" = "1" ] && [ -n "$SANDBOX_ROOT" ] && [ "$SANDBOX_ROOT" != "/" ] && [ "$SANDBOX_ROOT" != "$HOME" ]; then
    rm -rf "$SANDBOX_ROOT"
  fi

  export LANE_CONFIG_DIR="$SANDBOX_ROOT/config"
  export LANE_RUNTIME_DIR="$SANDBOX_ROOT/runtime"
  export LANE_PROJECTS_DIR="$SANDBOX_ROOT/projects"
  export LANE_ASSETS_DIR="$SANDBOX_ROOT/assets"
  export LANE_CACHE_DIR="$SANDBOX_ROOT/cache"

  mkdir -p \
    "$LANE_CONFIG_DIR" \
    "$LANE_RUNTIME_DIR" \
    "$LANE_PROJECTS_DIR" \
    "$LANE_ASSETS_DIR" \
    "$LANE_CACHE_DIR"

  # Seed user settings & secrets once so AI harnesses work out of the box without
  # ever mutating the live ~/.config/lane files (env vars override roots).
  live_cfg="${XDG_CONFIG_HOME:-$HOME/.config}/lane"
  for cfg_file in settings.json secrets.json; do
    if [ ! -f "$LANE_CONFIG_DIR/$cfg_file" ] && [ -f "$live_cfg/$cfg_file" ]; then
      cp "$live_cfg/$cfg_file" "$LANE_CONFIG_DIR/$cfg_file"
      chmod 600 "$LANE_CONFIG_DIR/$cfg_file" 2>/dev/null || true
    fi
  done
}

sandbox_cow_copy() {
  src="$1"
  dst="$2"
  rm -rf "$dst"
  if cp -cR "$src" "$dst" 2>/dev/null; then
    return 0
  fi
  cp -R "$src" "$dst"
}

sandbox_clone_project() {
  slug="$1"
  case "$slug" in
    ""|*/*|*..*|.*)
      echo "ERROR: Invalid project slug: $slug" >&2
      return 1
      ;;
  esac
  live_projects="$HOME/Lane/projects"
  live_thumbs="$HOME/Library/Caches/lane/thumbs"
  src_proj="$live_projects/$slug"
  if [ ! -d "$src_proj" ]; then
    echo "ERROR: Live project not found: $src_proj" >&2
    return 1
  fi
  sandbox_cow_copy "$src_proj" "$LANE_PROJECTS_DIR/$slug"
  if [ -d "$live_thumbs/$slug" ]; then
    mkdir -p "$LANE_CACHE_DIR/thumbs"
    sandbox_cow_copy "$live_thumbs/$slug" "$LANE_CACHE_DIR/thumbs/$slug"
  fi
  echo "Cloned '$slug' into sandbox via CoW: $LANE_PROJECTS_DIR/$slug"
}
