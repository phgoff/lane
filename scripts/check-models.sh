#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

MODE="full"
case "${1:-}" in
  "" ) ;;
  --models-only) MODE="models-only" ;;
  -h|--help)
    cat <<'EOF'
Usage: sh scripts/check-models.sh [--models-only]

  (default)      Validate docs/STATE_MACHINES.md index and run every
                 .agents/skills/verify-*/check.sh subsystem script.
  --models-only  Validate the index and run all TLA+ TLC model checks
                 in parallel across CPU cores (skips duplicate cargo/nsh
                 re-runs when scripts/verify.sh already ran them).
EOF
    exit 0
    ;;
  *)
    echo "Unknown option: $1 (use --help)" >&2
    exit 2
    ;;
esac

python3 - <<'PYINDEX'
from pathlib import Path
import re

root = Path(".agents/skills")
checks = {path.parent.name for path in root.glob("verify-*/check.sh") if path.parent.name != "verify-lane"}
if len(checks) < 18:
    raise SystemExit(f"Expected >= 18 executable verify-*/check.sh scripts, found {len(checks)}.")
index_path = Path("docs/STATE_MACHINES.md")
if index_path.is_file():
    skills = {path.parent.name for path in root.glob("verify-*/SKILL.md") if path.parent.name != "verify-lane"}
    index = index_path.read_text(encoding="utf-8")
    listed = set(re.findall(r"\(\.\./\.agents/skills/(verify-[a-z0-9-]+)/SKILL\.md\)", index))
    if skills != listed:
        raise SystemExit(
            f"Update docs/STATE_MACHINES.md and its verification skills. "
            f"Missing skills: {sorted(listed - skills)}. Missing links: {sorted(skills - listed)}."
        )
PYINDEX

ensure_tlc_jar() {
  cache=${XDG_CACHE_HOME:-"$HOME/Library/Caches"}/lane
  jar=${TLA2TOOLS:-"$cache/tla2tools-1.7.4.jar"}
  digest=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
  if [ ! -f "$jar" ] && [ -z "${TLA2TOOLS:-}" ]; then
    mkdir -p "$cache"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    curl -fLsS --retry 2 \
      https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar \
      -o "$tmp/tla2tools.jar"
    printf '%s  %s\n' "$digest" "$tmp/tla2tools.jar" | shasum -a 256 -c --status
    mv "$tmp/tla2tools.jar" "$jar"
    rm -rf "$tmp"
    trap - EXIT
  fi
}

if [ "$MODE" = "models-only" ]; then
  ensure_tlc_jar
  python3 - <<'PYTLC'
import concurrent.futures
import os
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

root = Path(".")
jobs = []
for check_sh in sorted(root.glob(".agents/skills/verify-*/check.sh")):
    skill_dir = check_sh.parent
    if skill_dir.name == "verify-lane":
        continue
    text = check_sh.read_text(encoding="utf-8")
    dir_val = str(skill_dir)
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line.startswith("sh scripts/check-tla.sh"):
            continue
        expanded = line.replace('"$dir/', f'"{dir_val}/').replace("$dir/", f"{dir_val}/")
        argv = shlex.split(expanded)
        label = f"{skill_dir.name}: {' '.join(argv[2:])}"
        jobs.append((label, argv))

if not jobs:
    raise SystemExit("No TLA+ checks discovered in .agents/skills/verify-*/check.sh")

workers = min(len(jobs), max(2, min(6, os.cpu_count() or 4)))
t0 = time.monotonic()

def run_one(item):
    label, argv = item
    s = time.monotonic()
    res = subprocess.run(argv, capture_output=True, text=True)
    return label, res.returncode, time.monotonic() - s, res.stdout, res.stderr

failures = []
with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
    for label, rc, dur, out, err in pool.map(run_one, jobs):
        if rc != 0:
            failures.append((label, rc, dur, out, err))
            print(f"  FAIL ({dur:.2f}s): {label}", file=sys.stderr)
        else:
            print(f"  OK   ({dur:.2f}s): {label}")

total = time.monotonic() - t0
if failures:
    for label, rc, _, out, err in failures:
        print(f"\n--- {label} (exit {rc}) ---", file=sys.stderr)
        if out:
            print(out[-2000:], file=sys.stderr)
        if err:
            print(err[-2000:], file=sys.stderr)
    sys.exit(1)

print(f"All {len(jobs)} TLA+ model checks passed in {total:.2f}s ({workers} workers).")
PYTLC
  exit 0
fi

ensure_tlc_jar
for skill in .agents/skills/verify-*; do
  [ "$skill" != ".agents/skills/verify-lane" ] || continue
  echo "Checking ${skill##*/}"
  sh "$skill/check.sh"
done
