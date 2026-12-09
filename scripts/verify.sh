#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

MODE="full"
case "${1:-}" in
  "") ;;
  --static-only) MODE="static-only" ;;
  --fast) MODE="fast" ;;
  --tests-only) MODE="tests-only" ;;
  -h|--help)
    cat <<'EOF'
Usage: sh scripts/verify.sh [--static-only | --fast | --tests-only]

  --static-only  Static checks, NSH boundary, privacy/hygiene, and
                 skill-index checks (<1s).
  --fast         Static checks + Rust tests/clippy + nsh check/build in parallel.
  --tests-only   All headless tests/*.test.tsx and subsystem .test.ts files in parallel.
  (default)      Full verification gate: static, Rust, nsh check/build,
                 all headless test suites, and all TLA+ models in parallel.
EOF
    exit 0
    ;;
  *)
    echo "Unknown option: $1 (use --help)" >&2
    exit 2
    ;;
esac

if command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="python3"
elif command -v python >/dev/null 2>&1; then
  PYTHON_BIN="python"
else
  echo "ERROR: python3 or python is required." >&2
  exit 1
fi

now_ms() {
  "$PYTHON_BIN" -c 'import time; print(int(time.monotonic() * 1000))'
}

fmt_dur() {
  "$PYTHON_BIN" -c "print(f'{($2 - $1) / 1000:.2f}s')"
}

TOTAL_START=$(now_ms)

run_headless_tests_parallel() {
  "$PYTHON_BIN" - << 'PYTESTS'
import concurrent.futures, glob, os, pathlib, random, shutil, subprocess, sys, tempfile, time

root = pathlib.Path.cwd()
test_files = sorted(glob.glob("tests/*.test.tsx"))
skill_files = sorted(glob.glob(".agents/skills/verify-*/*.test.ts"))
files = test_files + skill_files
if not test_files or not skill_files:
    raise SystemExit(f"Expected tests/*.test.tsx and subsystem .test.ts files, found {len(test_files)} and {len(skill_files)}")

warm = subprocess.run(["nsh", "test", skill_files[0]], capture_output=True, text=True)
if warm.returncode != 0:
    print(warm.stdout[-2000:], warm.stderr[-2000:], file=sys.stderr)
    raise SystemExit(warm.returncode)

remaining = test_files + skill_files[1:]
random.shuffle(remaining)
workers = min(len(remaining), max(2, min(8, os.cpu_count() or 4)))

def link_or_copy(src, dst):
    try:
        os.symlink(src, dst, target_is_directory=src.is_dir())
    except OSError:
        if src.is_dir():
            shutil.copytree(src, dst, symlinks=True)
        else:
            shutil.copy2(src, dst)

def run_isolated(rel_file):
    s = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="nsh-shard-") as tmp:
        work = pathlib.Path(tmp)
        for entry in root.iterdir():
            if entry.name in (".nsh", ".git", ".e2e-shots", "tests", ".agents", "nsh.json"):
                continue
            link_or_copy(entry, work / entry.name)
        shutil.copy2(root / "nsh.json", work / "nsh.json")
        if rel_file.startswith("tests/"):
            shutil.copytree(root / "tests", work / "tests")
            link_or_copy(root / ".agents", work / ".agents")
        else:
            link_or_copy(root / "tests", work / "tests")
            dst = work / rel_file
            dst.parent.mkdir(parents=True, exist_ok=True)
            for item in (root / rel_file).parent.iterdir():
                if item.is_file():
                    shutil.copy2(item, dst.parent / item.name)
                else:
                    link_or_copy(item, dst.parent / item.name)
        nsh_dst = work / ".nsh"
        nsh_dst.mkdir()
        for entry in (root / ".nsh").iterdir():
            if entry.name == "test":
                continue
            link_or_copy(entry, nsh_dst / entry.name)
        (nsh_dst / "test").mkdir()
        r = subprocess.run(["nsh", "test", rel_file], cwd=work, capture_output=True, text=True)
    return rel_file, r.returncode, time.monotonic() - s, r.stdout, r.stderr

t0 = time.monotonic()
with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
    results = list(pool.map(run_isolated, remaining))
total = time.monotonic() - t0

ran = {skill_files[0]} | {f for f, *_ in results}
if ran != set(files):
    raise SystemExit(f"Shard coverage mismatch: missing {sorted(set(files) - ran)}")

failed = []
for f, rc, dur, out, err in sorted(results, key=lambda x: x[0]):
    summary = [l for l in out.splitlines() if "passed," in l or "failed" in l]
    tail = summary[-1] if summary else ""
    if rc != 0:
        failed.append((f, rc, out, err))
        print(f"  FAIL ({dur:5.2f}s) {f} :: {tail}", file=sys.stderr)
    else:
        print(f"  OK   ({dur:5.2f}s) {f} :: {tail}")

if failed:
    for f, rc, out, err in failed:
        print(f"\n--- {f} (exit {rc}) ---", file=sys.stderr)
        print(out[-2000:], err[-2000:], file=sys.stderr)
    raise SystemExit(1)

print(f"All {len(files)} headless test files passed in {total:.2f}s ({workers} workers).")
PYTESTS
}

if [ "$MODE" = "tests-only" ]; then
  run_headless_tests_parallel
  exit 0
fi

echo "[1/3] Static checks, NSH boundary, privacy & skill-index audit..."
T0=$(now_ms)
"$PYTHON_BIN" - << 'PY'
import json, pathlib, re, subprocess, sys

root = pathlib.Path(".")
manifest = json.loads((root / "nsh.json").read_text(encoding="utf-8"))
assert "name" in manifest and "id" in manifest, "nsh.json missing name or id"
if "theme" in manifest:
    theme_path = root / manifest["theme"]
    assert theme_path.exists(), f"Missing theme file: {theme_path}"
    theme_data = json.loads(theme_path.read_text(encoding="utf-8"))
    css_vars = theme_data.get("cssVars", {})
    light_keys = set(css_vars.get("light", {}).keys())
    dark_keys = set(css_vars.get("dark", {}).keys())
    if light_keys != dark_keys:
        raise SystemExit(
            f"theme.json light/dark token mismatch. Light-only: {sorted(light_keys - dark_keys)}. "
            f"Dark-only: {sorted(dark_keys - light_keys)}."
        )

assert (root / "ui" / "hugeicons-data.ts").is_file(), "Missing vendored ui/hugeicons-data.ts"
assert not (root / "node_modules").exists(), "Forbidden node_modules directory in NSH app"

tsconfig = json.loads((root / "tsconfig.json").read_text(encoding="utf-8"))
assert tsconfig.get("extends") == "./.nsh/tsconfig.json", "tsconfig.json must extend ./.nsh/tsconfig.json"
assert "baseUrl" not in tsconfig.get("compilerOptions", {}), "tsconfig.json must not set removed baseUrl"

agents_md = root / "AGENTS.md"
if agents_md.exists() and agents_md.stat().st_size > 2048:
    raise SystemExit(f"AGENTS.md is {agents_md.stat().st_size} bytes (max 2048). Turn rules into lints/tests, not prose.")

design_rules_md = root / "DESIGN_RULES.md"
if design_rules_md.exists() and design_rules_md.stat().st_size > 2560:
    raise SystemExit(f"DESIGN_RULES.md is {design_rules_md.stat().st_size} bytes (max 2560). Keep only irreducible design calls.")

skills_root = root / ".agents" / "skills"
stale_skill_prose = sorted(str(p) for p in skills_root.glob("**/SKILL.md"))
if stale_skill_prose:
    raise SystemExit(f"Forbidden unstructured SKILL.md prose ({len(stale_skill_prose)} files): {stale_skill_prose[:3]}. Keep executable check.sh/.tla/.test.ts only.")
verify_checks = {p.parent.name for p in skills_root.glob("verify-*/check.sh") if p.parent.name != "verify-lane"}
assert len(verify_checks) >= 18, f"Expected >= 18 executable subsystem check.sh scripts, found {len(verify_checks)}"

node_import = re.compile(r'''\b(?:from\s+|import\b\s*(?:\(\s*)?)["']node:''')
destructured_props = re.compile(
    r'\bfunction\s+[A-Z]\w*\s*\(\s*\{'
    r'|\b(?:const|let|var)\s+[A-Z]\w*\s*=\s*(?:async\s+)?\(\s*\{'
    r'|\b(?:const|let|var)\s+\{[^;]*?\}\s*=\s*props\b(?!\s*[.\[?])'
)
jsx_tokens = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'"""
    r"""|\x60(?:\\.|[^\x60\\])*\x60|=>|/>|[{}>]|<(?P<close>/)?(?P<tag>[A-Za-z][\w.:-]*)(?=[\s/>])"""
    r"""|\b(?P<attr>[\w:-]+)\s*=(?![=>])"""
)
zero_opacity = re.compile(
    r"""(?<![\w-])opacity["']?\s*:\s*(?:0+(?:\.0*)?|\.0+)(?![\w.])"""
    r"""|(?<![\w-])opacity["']?\s*:\s*[^,\n}]+?\?\s*(?:0+(?:\.0*)?|\.0+)\s*:"""
    r"""|(?<![\w-])opacity["']?\s*:\s*[^,\n}]+?:\s*(?:0+(?:\.0*)?|\.0+)(?![\w.])"""
    r"""|(?<![\w-])opacity-0(?![\w.-])"""
)
bare_ref_id_fallback = re.compile(r"""\bsrc\s*:\s*[^,\n}]+\?\?\s*(?:card\.id|refId)\b""")
lint_bypass = re.compile(r"""(?:oxlint-disable|eslint-disable|@ts-ignore|@ts-nocheck|\bas\s+any\b)""")
rust_complexity_allow = re.compile(r"""#\[allow\([^)]*clippy::cognitive_complexity""")
rust_args_allow = re.compile(r"""#\[allow\([^)]*clippy::too_many_arguments""")
custom_font_re = re.compile(r"""@font-face|\.woff2\b""")
wgsl_uniforms_re = re.compile(r"""struct\s+Uniforms\s*\{([^}]*)\}""", re.S)
wgsl_active_field_re = re.compile(r"""\bactive\s*:""")
test_skip_re = re.compile(r"""\btest\.(?:skip|only)\s*\(""")
popover_open_re = re.compile(r"""<(?:Ui)?Popover\b""")
webview_wrapper = re.compile(r"\b(?:frame-webview|live-preview)(?=\W|$)")
personal_home = re.compile(r"/Users/(?!you\b|alice\b|bob\b|example\b)[A-Za-z0-9._-]+/")
personal_terms = re.compile(
    r"~/folio\b|\bfolio\b|\bantigravity-ultra\b|\bultra 2\b|\bphirathat\b|\bimage_generate\b|\bcompose_animated_svg\b|\bexport_motion\b",
    re.I,
)


def transparent_webviews(source):
    parents = []
    violations = set()
    for opening in jsx_tokens.finditer(source):
        name = opening["tag"]
        if name is None:
            continue
        braces = 0
        attribute = None
        transparent = False
        for end in jsx_tokens.finditer(source, opening.end()):
            token = end[0]
            if braces == 0 and (end["attr"] or token in (">", "/>")):
                if attribute and attribute["attr"] in ("style", "class", "classList"):
                    transparent |= bool(zero_opacity.search(source[attribute.end():end.start()]))
                attribute = end
                if token in (">", "/>"):
                    break
            elif token == "{":
                braces += 1
            elif token == "}":
                braces -= 1
        else:
            continue
        if opening["close"]:
            for index in range(len(parents) - 1, -1, -1):
                if parents[index][0] == name:
                    del parents[index:]
                    break
            continue

        attrs = source[opening.end():end.start()]
        offset = opening.start() if transparent else None
        if name == "WebView":
            violations.update(parent for _, parent in parents if parent is not None)
        if offset is not None and (name == "WebView" or webview_wrapper.search(attrs)):
            violations.add(offset)
        if end[0] != "/>":
            parents.append((name, offset))
    return sorted(violations)

errors = []
for p in sorted(root.rglob("*.ts*")):
    if ".nsh" in p.parts or "node_modules" in p.parts or "target" in p.parts:
        continue
    txt = p.read_text(encoding="utf-8")
    if node_import.search(txt):
        errors.append(f"{p}: forbidden node:* import (use bare NSH standard modules)")
    if destructured_props.search(txt):
        errors.append(f"{p}: destructured component props break NSH reactivity")
    if p.suffix == ".tsx" and re.search(r'(?<!:)#[0-9a-fA-F]{3,8}\b', txt):
        errors.append(f"{p}: raw hex color in TSX (move into theme.json)")
    if p.suffix == ".tsx" and re.search(r'<Text\b[^>]*\bnumberOfLines\s*=', txt):
        errors.append(f"{p}: <Text numberOfLines=...> is invalid in NSH (use style={{ numberOfLines: 1 }})")
    if p.suffix == ".tsx" and re.search(r'<WebView\b[^>]*\bsource\s*=', txt):
        errors.append(f"{p}: <WebView source=...> is invalid in NSH (use src=...)")
    if p.parts[0] in ("pages", "components", "ui") and custom_font_re.search(txt):
        errors.append(f"{p}: custom @font-face/.woff2 forbidden in app chrome (use system font)")
    for um in wgsl_uniforms_re.finditer(txt):
        if wgsl_active_field_re.search(um.group(1)):
            line = txt.count("\n", 0, um.start()) + 1
            errors.append(f"{p}:{line}: WGSL uniform field named 'active' is a reserved keyword")
    if p.parts[0] in ("tests", "e2e") and test_skip_re.search(txt):
        errors.append(f"{p}: test.skip/test.only forbidden (fix or delete the test instead)")
    if p.suffix == ".tsx" and ("<UiPopover" in txt or "<Popover" in txt):
        for pm in popover_open_re.finditer(txt):
            sub = txt[pm.start():pm.start() + 1800]
            tm = re.search(r"\btrigger\s*=\s*\{", sub)
            if not tm:
                continue
            depth = 0
            end = None
            for i in range(tm.end() - 1, len(sub)):
                if sub[i] == "{":
                    depth += 1
                elif sub[i] == "}":
                    depth -= 1
                    if depth == 0:
                        end = i
                        break
            if end is not None and re.search(r"\bonPress\s*=", sub[tm.end():end]):
                line = txt.count("\n", 0, pm.start()) + 1
                errors.append(f"{p}:{line}: <Popover>/<UiPopover> trigger must not define onPress (double-toggles open state)")
    if p.suffix == ".tsx" and ("<WebView" in txt or webview_wrapper.search(txt)):
        for offset in transparent_webviews(txt):
            line = txt.count("\n", 0, offset) + 1
            errors.append(
                f"{p}:{line}: zero opacity on a WebView or its wrapper stalls WKWebView compositing and causes white flashes. "
                "Fix: keep WebView opacity at 1 and render a cached snapshot <Image style={{ zIndex: 10 }}> above it until loaded."
            )
    if bare_ref_id_fallback.search(txt):
        errors.append(
            f"{p}: bare card.id/refId fallback in reference src creates broken blank canvas cards. "
            "Fix: parse via resolvePinReferenceSource() or guard with isResolvableReferenceSrc()."
        )
    if ".agents" not in p.parts:
        m = lint_bypass.search(txt)
        if m:
            line = txt.count("\n", 0, m.start()) + 1
            errors.append(f"{p}:{line}: forbidden lint/type bypass ({m.group(0)}). Fix the root type or complexity issue.")

for p in sorted((root / "ext").rglob("*.rs")):
    if "target" in p.parts:
        continue
    txt = p.read_text(encoding="utf-8")
    m = rust_complexity_allow.search(txt)
    if m:
        line = txt.count("\n", 0, m.start()) + 1
        errors.append(f"{p}:{line}: forbidden Rust clippy::cognitive_complexity suppression. Decompose the function instead.")
    if p.name != "lib.rs":
        m = rust_args_allow.search(txt)
        if m:
            line = txt.count("\n", 0, m.start()) + 1
            errors.append(f"{p}:{line}: forbidden Rust clippy::too_many_arguments suppression outside lib.rs FFI. Pass a struct instead.")

try:
    tracked = subprocess.check_output(["git", "ls-files"], text=True).splitlines()
except Exception:
    tracked = []

binary_exts = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".icns", ".ico", ".pdf", ".woff2", ".ttf", ".otf"}
for rel in tracked:
    if rel.lower().endswith(".secret"):
        errors.append(f"{rel}: forbidden tracked .secret file (updater signing keys must never be committed)")
        continue
    if rel in ("LICENSE", "scripts/verify.sh"):
        continue
    p = root / rel
    if not p.is_file() or p.suffix.lower() in binary_exts:
        continue
    try:
        txt = p.read_text(encoding="utf-8")
    except Exception:
        continue
    for lineno, line in enumerate(txt.splitlines(), 1):
        if personal_home.search(line):
            errors.append(f"{rel}:{lineno}: personal home directory path in tracked file")
        if personal_terms.search(line):
            errors.append(f"{rel}:{lineno}: private/personal reference in tracked file")

if errors:
    print("FAIL:\n  " + "\n  ".join(errors), file=sys.stderr)
    sys.exit(1)
print("  OK: static, NSH, privacy & skill-index checks passed.")
PY

resolve_oxlint() {
  if command -v oxlint >/dev/null 2>&1; then
    command -v oxlint
    return 0
  fi
  for candidate in "$HOME/.local/share/vite-plus"/*/node_modules/.pnpm/node_modules/.bin/oxlint; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if OXLINT_BIN=$(resolve_oxlint); then
  OXLINT_DIR=$(dirname "$OXLINT_BIN")
  if PATH="$OXLINT_DIR:$PATH" command -v tsgolint >/dev/null 2>&1; then
    PATH="$OXLINT_DIR:$PATH" "$OXLINT_BIN" --type-aware -c .oxlintrc.json --tsconfig ./tsconfig.json --format unix .
  else
    PATH="$OXLINT_DIR:$PATH" "$OXLINT_BIN" -c .oxlintrc.json --format unix .
  fi
  echo "  OK: oxlint AI complexity & type-safety rules passed."
fi
T1=$(now_ms)
echo "  done in $(fmt_dur "$T0" "$T1")"

if [ "$MODE" = "static-only" ]; then
  exit 0
fi

if ! command -v cargo >/dev/null 2>&1 || [ ! -f "ext/core/Cargo.toml" ]; then
  echo "ERROR: cargo or ext/core/Cargo.toml not found." >&2
  exit 1
fi

if ! command -v nsh >/dev/null 2>&1; then
  echo "ERROR: nsh CLI not installed. Install with: curl -fsSL https://nsh.dev/install.sh | sh" >&2
  exit 1
fi

LOG_DIR=$(mktemp -d)
trap 'rm -rf "$LOG_DIR"' EXIT

echo "[2/3] Running Rust tests + clippy and nsh check + build..."
T2=$(now_ms)

RUST_RC=0
NSH_RC=0

(
  cargo test --locked --manifest-path ext/core/Cargo.toml --quiet \
    && cargo clippy --locked --manifest-path ext/core/Cargo.toml --all-targets -- -D warnings
) >"$LOG_DIR/rust.log" 2>&1 || RUST_RC=$?

if [ -f ".nsh/rust/.built" ]; then
  if [ "ext/core/src/lib.rs" -nt ".nsh/rust/.built" ] || [ "ext/core/src/schema.rs" -nt ".nsh/rust/.built" ]; then
    rm -f .nsh/rust/.built .nsh/rust/description.json
  fi
fi

if [ "$RUST_RC" -eq 0 ]; then
  (
    nsh check && nsh build
  ) >"$LOG_DIR/nsh.log" 2>&1 || NSH_RC=$?
fi

T3=$(now_ms)
if [ "$RUST_RC" -ne 0 ] || [ "$NSH_RC" -ne 0 ]; then
  if [ "$RUST_RC" -ne 0 ]; then
    echo "FAIL: Rust tests/clippy (exit $RUST_RC):" >&2
    cat "$LOG_DIR/rust.log" >&2
  fi
  if [ "$NSH_RC" -ne 0 ]; then
    echo "FAIL: nsh check/build (exit $NSH_RC):" >&2
    cat "$LOG_DIR/nsh.log" >&2
  fi
  exit 1
fi
echo "  OK: Rust tests + clippy and nsh check + build passed in $(fmt_dur "$T2" "$T3")"

if [ "$MODE" = "fast" ]; then
  TOTAL_END=$(now_ms)
  echo "FAST VERIFICATION GATES PASSED in $(fmt_dur "$TOTAL_START" "$TOTAL_END")."
  exit 0
fi

echo "[3/3] Running all TLA+ models and parallel headless test suites..."
T4=$(now_ms)

(
  sh scripts/check-models.sh --models-only
) >"$LOG_DIR/tla.log" 2>&1 &
PID_TLA=$!

(
  run_headless_tests_parallel
) >"$LOG_DIR/nsh-test.log" 2>&1 &
PID_TEST=$!

TLA_RC=0
TEST_RC=0
wait "$PID_TLA" || TLA_RC=$?
wait "$PID_TEST" || TEST_RC=$?

T5=$(now_ms)
if [ "$TLA_RC" -ne 0 ] || [ "$TEST_RC" -ne 0 ]; then
  if [ "$TLA_RC" -ne 0 ]; then
    echo "FAIL: TLA+ models (exit $TLA_RC):" >&2
    tail -n 60 "$LOG_DIR/tla.log" >&2
  fi
  if [ "$TEST_RC" -ne 0 ]; then
    echo "FAIL: headless tests (exit $TEST_RC):" >&2
    cat "$LOG_DIR/nsh-test.log" >&2
  fi
  exit 1
fi

TOTAL_END=$(now_ms)
echo "  OK: TLA+ models + headless test suites passed in $(fmt_dur "$T4" "$T5")"
echo "ALL VERIFICATION GATES PASSED in $(fmt_dur "$TOTAL_START" "$TOTAL_END")."
