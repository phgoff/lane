#!/bin/sh
set -eu

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

FIXTURE_ROOT="$(mktemp -d /tmp/lane-e2e.XXXXXX)"
trap 'rm -rf "$FIXTURE_ROOT"' EXIT

journey=e2e/macos.test.tsx
mkdir -p "$ROOT_DIR/.e2e-shots"
rm -f "$ROOT_DIR/.e2e-shots/"*.png

python3 - "$FIXTURE_ROOT" "$journey" "$@" << 'PY'
import http.server, json, os, pathlib, subprocess, sys, threading, time

root = pathlib.Path(sys.argv[1])
proj = root / "projects" / "e2e-delivery-studio"
(proj / "pages").mkdir(parents=True, exist_ok=True)
(proj / "_system").mkdir(parents=True, exist_ok=True)
(proj / ".agents" / "skills" / "studio-polish").mkdir(parents=True, exist_ok=True)
(proj / ".agents" / "skills" / "studio-polish" / "SKILL.md").write_text(
    "---\nname: studio-polish\ndescription: Tighten spacing, hierarchy, and contrast for E2E Delivery Studio screens.\n---\n\n# Studio Polish\n\nAudit typography scale, card spacing, and button contrast.\n",
    encoding="utf-8",
)

manifest = {
    "name": "E2E Delivery Studio",
    "summary": "Isolated E2E fixture for real macOS window, WKWebView, layers, and visual QA.",
    "updated": "2026-11-25T17:00:00Z",
    "pages": [
        {"id": "page-1", "title": "Page 1"},
        {"id": "system", "title": "System"},
    ],
    "frames": [
        {
            "id": "ios-home",
            "page": "page-1",
            "title": "iOS home",
            "file": "pages/ios-home.html",
            "device": "ios",
            "profile": "iphone-15",
            "width": 393,
            "height": 852,
            "x": 0,
            "y": 0,
            "round": 1,
            "flow": "checkout",
            "order": 1,
            "references": [],
            "adopted": [],
            "notes": "Primary checkout screen.",
            "status": "draft",
        },
        {
            "id": "web-page",
            "page": "page-1",
            "title": "Web page",
            "file": "pages/web-page.html",
            "device": "web",
            "profile": "web",
            "width": 1280,
            "height": 832,
            "x": 0,
            "y": 952,
            "round": 1,
            "flow": "checkout",
            "order": 2,
            "references": [],
            "adopted": [],
            "notes": "Web landing layout.",
            "status": "draft",
        },
        {
            "id": "desktop-app",
            "page": "page-1",
            "title": "Desktop app",
            "file": "pages/desktop-app.html",
            "device": "desktop",
            "profile": "mac-window",
            "width": 1440,
            "height": 900,
            "x": 1360,
            "y": 952,
            "round": 1,
            "flow": "desktop",
            "order": 1,
            "references": [],
            "adopted": [],
            "notes": "Desktop studio layout.",
            "status": "draft",
        },
    ],
}
(proj / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

tokens_css = """/* Lane palette: start */
:root, html[data-theme="light"], .theme-light {
  --color-bg: #FFFFFF;
  --color-surface-1: #F9F9F9;
  --color-text-primary: #131315;
  --color-text-secondary: #6B6B6B;
  --color-accent: #2563EB;
}
html[data-theme="dark"], .dark, .theme-dark {
  --color-bg: #0E0E0F;
  --color-surface-1: #18181A;
  --color-text-primary: #EDEDEF;
  --color-text-secondary: #B4B4B9;
  --color-accent: #60A5FA;
}
/* Lane palette: end */
"""
(proj / "_system" / "tokens.css").write_text(tokens_css, encoding="utf-8")

# Keep the copied document loading while the native test inspects its pixels.
# The source finishes normally and supplies the thumbnail.
class DelayedAsset(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(2)
        self.send_response(204)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def log_message(self, *args):
        pass

asset_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DelayedAsset)
ios_html = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Your cart</title>
  <link rel="stylesheet" href="../_system/tokens.css" />
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: var(--color-bg); color: var(--color-text-primary); padding: max(20px, env(safe-area-inset-top)) 20px max(24px, env(safe-area-inset-bottom)); }
    .cart-main { display: flex; flex-direction: column; gap: 16px; }
    .hero-card { background: var(--color-surface-1); border-radius: 16px; padding: 16px; display: flex; align-items: center; gap: 14px; }
    .thumb { width: 64px; height: 64px; border-radius: 12px; object-fit: cover; background: #E5E7EB; }
    .cta { margin-top: 24px; background: #131315; color: #FFFFFF; border: 0; border-radius: 999px; padding: 14px 20px; font-size: 15px; font-weight: 500; width: 100%; }
    html[data-theme="dark"] .cta { background: #EDEDEF; color: #131315; }
  </style>
</head>
<body>
  <script>
    // Hold the copy's load event open so the E2E can inspect its first canvas pixels.
    if (location.pathname.includes("-copy")) {
      new Image().src = "http://127.0.0.1:DELAY_PORT/checkout-image";
    }
  </script>
  <main class="cart-main">
    <header class="cart-header">
      <h1>Your cart</h1>
      <p>Cafe Nora · 25-35 min</p>
    </header>
    <article class="hero-card">
      <img id="matcha-photo" class="thumb" alt="Matcha" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64'%3E%3Crect width='64' height='64' rx='12' fill='%2386efac'/%3E%3C/svg%3E" />
      <div>
        <h2>Iced matcha latte</h2>
        <p>$6.50</p>
      </div>
    </article>
    <article class="hero-card">
      <img class="thumb" alt="Croissant" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64'%3E%3Crect width='64' height='64' rx='12' fill='%23fde68a'/%3E%3C/svg%3E" />
      <div>
        <h2>Almond croissant</h2>
        <p>$4.90</p>
      </div>
    </article>
    <button class="cta" data-goto="web-page">Continue to delivery</button>
  </main>
  <div id="extra-section" style="position:absolute;left:20px;right:20px;top:520px;">
    <h2 style="margin:0;height:32px;line-height:32px;font-size:16px;">From prompt to <em>pixels.</em></h2>
    EXTRA_ROWS
    <footer id="deep-footer" style="margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--color-surface-1);"><div id="deep-inner"><p id="deep-note" style="margin:0;height:20px;line-height:20px;font-size:12px;">Deep footer copy</p></div></footer>
  </div>
  <div data-test-document style="position: fixed; right: 0; bottom: 0; width: 1px; height: 1px;"></div>
  <script>document.querySelector('[data-test-document]').id = 'checkout-document-' + performance.timeOrigin;</script>
</body>
</html>
"""
extra_rows = "".join(
    f"<div class='detail-row' style='height:18px;line-height:18px;font-size:12px'>Detail item {i}</div>"
    for i in range(1, 11)
)
(proj / "pages" / "ios-home.html").write_text(
    ios_html.replace("DELAY_PORT", str(asset_server.server_port)).replace("EXTRA_ROWS", extra_rows),
    encoding="utf-8",
)
(proj / "pages" / "web-page.html").write_text("<!doctype html><html><head><link rel='stylesheet' href='../_system/tokens.css'></head><body><main><h1>Web checkout</h1></main></body></html>\n", encoding="utf-8")
(proj / "pages" / "desktop-app.html").write_text("<!doctype html><html><head><link rel='stylesheet' href='../_system/tokens.css'></head><body><main><h1>Desktop dashboard</h1><div style='width:1px;height:1px'></div><script>document.querySelector('main > div').id = 'document-' + performance.timeOrigin;</script></main></body></html>\n", encoding="utf-8")

import shutil
(proj / "references").mkdir(parents=True, exist_ok=True)
icon_src = pathlib.Path("assets/icon.png")
if icon_src.exists():
    shutil.copy2(icon_src, proj / "references" / "delivery-ref.png")
    (root / "assets").mkdir(exist_ok=True)
    shutil.copy2(icon_src, root / "assets" / "Drop on canvas.png")
    shutil.copy2(icon_src, root / "assets" / "Drop on frame.png")

# Exercise a real custom ACP process and draft MCP handshake without a network dependency.
registry_fixture = root / "registry-fixture.py"
registry_fixture.write_text(r"""
import json, os, sys, time, urllib.request

mcp_url = None

def tool(name, arguments):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
    req = urllib.request.Request(mcp_url, json.dumps(payload).encode(), {"Content-Type":"application/json","Accept":"application/json, text/event-stream"})
    with urllib.request.urlopen(req, timeout=5) as response:
        result = json.load(response)["result"]
    assert not result.get("isError"), result
    return result["structuredContent"]

mode, expected_arg = sys.argv[1:]
assert expected_arg == "value with spaces"
for line in sys.stdin:
    msg = json.loads(line)
    method, params = msg.get("method"), msg.get("params", {})
    if "id" not in msg:
        continue
    if mode == "mcp":
        assert os.environ["FIXTURE_ENV"] == "mcp-value"
        if method == "initialize":
            result = {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name":"fixture", "version":"1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": "fixture_tool", "description": "Fixture tool", "inputSchema": {"type":"object"}}]}
        else:
            raise AssertionError(method)
    elif method == "initialize":
        result = {"protocolVersion": 1, "agentInfo": {"name": "opencode", "version": "2.2.7"}}
    elif method == "session/new":
        assert os.environ["FIXTURE_ENV"] == "acp-value"
        servers = params.get("mcpServers") or []
        if servers:
            assert [server["name"] for server in servers] == ["lane", "fixture-server"]
            mcp_url = servers[0]["url"]
            assert mcp_url.startswith("http://127.0.0.1:") and "/mcp/" in mcp_url
        else:
            mcp_url = None
        current_model = "fixture/default"
        result = {"sessionId": "fixture-session", "configOptions": [{
            "id": "model", "type": "select", "category": "model", "currentValue": current_model,
            "options": [{"value": current_model, "name": "Fixture Default"}, {"value": "fixture/selected", "name": "Handoff Model" if mode == "handoff" else "Fixture Selected"}],
        }]}
    elif method == "session/set_config_option":
        current_model = params["value"]
        result = {}
    elif method == "session/prompt":
        assert mcp_url is not None
        assert current_model == "fixture/selected"
        text = params["prompt"][0]["text"]
        request = text.rsplit("\n\nUser request:\n", 1)[-1]
        if request in ("Handoff origin.", "Handoff next."):
            answer = "Keep the bright blue accent."
            if request == "Handoff next.":
                assert mode == "handoff" and "Recent chat transcript" in text
                assert "Handoff origin." in text and answer in text
                answer = "The new agent received the prior conversation."
            print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {
                "sessionUpdate": "agent_message_chunk", "content": {"text": answer},
            }}}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}}), flush=True)
            continue
        if "Ask fixture question" in request:
            permission = {"sessionId": "fixture-session", "toolCall": {"title": "question"}, "options": [
                {"kind": "allow_once", "optionId": "once", "name": "Allow once"}]}
            print(json.dumps({"jsonrpc": "2.0", "id": "permission", "method": "session/request_permission", "params": permission}), flush=True)
            approved = json.loads(sys.stdin.readline())
            assert approved["id"] == "permission" and approved["result"] == {
                "outcome": {"outcome": "selected", "optionId": "once"}}
            question = {"sessionId": "fixture-session", "mode": "form", "message": "How should the checkout look?",
                        "requestedSchema": {"type": "object", "required": ["tone"], "properties": {
                            "tone": {"type": "string", "title": "Visual tone", "oneOf": [
                                {"const": "quiet", "title": "Quiet", "description": "Use restrained color and emphasize the checkout hierarchy."},
                                {"const": "bold", "title": "Bold", "description": "Give each step a distinct color and larger heading."}]},
                            "notes": {"type": "string", "title": "Design notes"}}}}
            print(json.dumps({"jsonrpc": "2.0", "id": "fixture-question", "method": "elicitation/create", "params": question}), flush=True)
            reply = json.loads(sys.stdin.readline())
            assert reply["id"] == "fixture-question" and reply["result"] == {
                "action": "accept", "content": {"tone": "quiet", "notes": "Keep the cart compact."}}
            print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "Received your checkout preferences."}},
            }}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}}), flush=True)
            continue
        if "Fixture steering turn" in request:
            def update(text):
                print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {
                    "sessionUpdate": "agent_message_chunk", "content": {"text": text},
                }}}), flush=True)

            update("Working in the original turn.")
            steer = json.loads(sys.stdin.readline())
            assert steer["method"] == "_session/steering" and steer["params"] == {
                "sessionId": "fixture-session", "prompt": [{"type": "text", "text": "Keep the controls compact."}],
            }
            print(json.dumps({"jsonrpc": "2.0", "id": steer["id"], "result": {"outcome": "injected"}}), flush=True)
            update("Guidance arrived in the original turn.")
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}}), flush=True)
            continue
        if "Fixture slow race" in request:
            import time
            time.sleep(7.5)
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}}), flush=True)
            continue
        if "Queued fixture follow-up" in request:
            print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {
                "sessionUpdate": "agent_message_chunk", "content": {"text": "Queued follow-up ran after the original turn."},
            }}}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}}), flush=True)
            continue
        context = tool("get_context", {"frames": ["desktop-app"]})
        result = tool("apply_changes", {"expectedRevision": context["revision"], "files": [{
            "frameId": "desktop-app",
            "html": context["frameHtml"]["desktop-app"].replace("Desktop dashboard", "Agent updated desktop"),
        }]})
        assert result["ok"] and result["changedFrames"] == ["desktop-app"]
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "Custom ACP turn completed."}},
        }}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {
            "sessionUpdate": "usage_update", "used": 113000, "size": 1000000,
        }}}), flush=True)
        result = {"stopReason":"end_turn", "usage": {"inputTokens":14600, "outputTokens":2000, "cachedReadTokens":960000, "thoughtTokens":8900, "totalTokens":985500}}
    else:
        raise AssertionError(method)
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
""", encoding="utf-8")
config = root / "config"
config.mkdir()
config.joinpath("settings.json").write_text(json.dumps({
    "customHarnesses": [{
        "id": "fixture-agent", "label": "Fixture Agent", "command": sys.executable,
        "args": [str(registry_fixture), "acp", "value with spaces"],
        "env": {"FIXTURE_ENV": "acp-value"}, "injectMcp": True, "defaultModel": "fixture/selected",
    }, {
        "id": "handoff-agent", "label": "Handoff Agent", "command": sys.executable, "icon": "antigravity",
        "args": [str(registry_fixture), "handoff", "value with spaces"],
        "env": {"FIXTURE_ENV": "acp-value"}, "injectMcp": True, "defaultModel": "fixture/selected",
    }] + [{
        "id": f"overflow-{index}", "label": f"Overflow Agent {index}",
        "command": f"lane-unavailable-fixture-{index}", "defaultModel": f"overflow-model-{index}",
    } for index in range(1, 5)],
    "mcpServers": [{
        "id":"fixture-server", "name": "Fixture server", "enabled": True,
        "transport": "stdio", "command": sys.executable,
        "args": [str(registry_fixture), "mcp", "value with spaces"],
        "env": {"FIXTURE_ENV": "mcp-value"},
    }, {
        "id": "disabled-server", "name": "Disabled server", "enabled": False,
        "transport": "http", "url": "https://example.com/mcp",
    }],
}), encoding="utf-8")
# Heavy animated 1440x4473 fixture project for real macOS CADisplayLink pan/zoom perf regression testing.
perf_proj = root / "projects" / "e2e-heavy-perf"
(perf_proj / "pages").mkdir(parents=True, exist_ok=True)
(perf_proj / "_system").mkdir(parents=True, exist_ok=True)
(perf_proj / "_system" / "tokens.css").write_text(tokens_css, encoding="utf-8")
perf_manifest = {
    "name": "E2E Heavy Perf Canvas",
    "summary": "Heavy 1440x4473 animated landing fixture for macOS frame-pacing regression checks.",
    "updated": "2026-12-06T12:00:00Z",
    "pages": [{"id": "landing", "title": "Landing Page"}],
    "frames": [
        {
            "id": "heavy-hero-1",
            "page": "landing",
            "title": "Heavy Hero 1",
            "file": "pages/heavy-hero-1.html",
            "device": "web",
            "profile": "web",
            "width": 1440,
            "height": 4473,
            "x": 0,
            "y": 0,
            "round": 1,
            "order": 1,
            "status": "draft",
        },
        {
            "id": "heavy-hero-2",
            "page": "landing",
            "title": "Heavy Hero 2",
            "file": "pages/heavy-hero-2.html",
            "device": "web",
            "profile": "web",
            "width": 1440,
            "height": 4473,
            "x": 1560,
            "y": 0,
            "round": 1,
            "order": 2,
            "status": "draft",
        },
    ],
}
(perf_proj / "manifest.json").write_text(json.dumps(perf_manifest, indent=2) + "\n", encoding="utf-8")
heavy_cards = "\n".join(
    f"""<article class="perf-card">
      <div class="orb" style="will-change:transform"></div>
      <h3>Section {i}: Lane 120Hz Vector Pipeline</h3>
      <p>Crisp typography at every zoom octave with live animation loops paused during camera gestures.</p>
      <div class="shimmer-bar" style="will-change:transform"></div>
    </article>"""
    for i in range(1, 37)
)
heavy_html = f"""<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8" />
<link rel="stylesheet" href="../_system/tokens.css" />
<style>
  @keyframes orbSpin {{ from {{ transform: rotate(0deg); }} to {{ transform: rotate(360deg); }} }}
  @keyframes shimmer {{ 0% {{ transform: translateX(-60%); }} 100% {{ transform: translateX(160%); }} }}
  @keyframes floatY {{ 0%, 100% {{ transform: translateY(0px); }} 50% {{ transform: translateY(-8px); }} }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; width: 1440px; min-height: 4473px; padding: 64px 80px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #ffffff; color: #111114; }}
  .glass-bar {{ display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; border-radius: 999px; background: rgba(255, 255, 255, 0.78); border: 1px solid #e4e7f0; backdrop-filter: blur(12px); margin-bottom: 32px; }}
  .hero {{ padding: 48px; border-radius: 28px; background: linear-gradient(135deg, #f6f8ff, #ffffff); border: 1px solid #e4e7f0; margin-bottom: 40px; animation: floatY 4.5s ease-in-out infinite; }}
  .hero h1 {{ margin: 0 0 16px; font-size: 72px; letter-spacing: -0.04em; line-height: 1.02; }}
  .hero p {{ margin: 0; font-size: 24px; color: #525566; }}
  .grid {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }}
  .perf-card {{ position: relative; overflow: hidden; padding: 28px; min-height: 280px; border-radius: 20px; background: #f8f9fc; border: 1px solid #e5e7ef; box-shadow: 0 6px 24px rgba(15, 23, 42, 0.05); }}
  .perf-card h3 {{ margin: 16px 0 8px; font-size: 22px; }}
  .perf-card p {{ margin: 0; font-size: 15px; line-height: 1.5; color: #5b5e6b; }}
  .orb {{ width: 32px; height: 32px; border-radius: 50%; border: 3px solid #2563eb; border-top-color: transparent; animation: orbSpin 1.1s linear infinite; }}
  .shimmer-bar {{ position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: linear-gradient(90deg, transparent, #3b82f6, transparent); animation: shimmer 2.4s linear infinite; }}
</style>
</head>
<body>
  <header class="glass-bar"><strong>Lane</strong><span>120Hz Vector Stage · Live Benchmark</span></header>
  <section class="hero">
    <h1>From prompt to pixels.</h1>
    <p id="perf-counter">Tick 0 · Frame 0</p>
  </section>
  <section class="grid">{heavy_cards}</section>
  <script>
    const counter = document.getElementById("perf-counter");
    let ticks = 0, frames = 0;
    setInterval(() => {{
      ticks++;
      if (counter) counter.textContent = "Tick " + ticks + " · Frame " + frames;
    }}, 50);
    setInterval(() => {{
      document.body.dataset.pulse = String(ticks % 2);
    }}, 120);
    const rafLoop = () => {{
      frames++;
      if (counter && (frames % 2 === 0)) counter.dataset.f = String(frames);
      requestAnimationFrame(rafLoop);
    }};
    requestAnimationFrame(rafLoop);
  </script>
</body>
</html>
"""
(perf_proj / "pages" / "heavy-hero-1.html").write_text(heavy_html, encoding="utf-8")
(perf_proj / "pages" / "heavy-hero-2.html").write_text(
    heavy_html.replace("From prompt to pixels.", "Built for speed."), encoding="utf-8"
)

perf_report_dir = root / "perf"
perf_report_dir.mkdir(exist_ok=True)
drag_audit_path = root / "drag-audit.json"

threading.Thread(target=asset_server.serve_forever, daemon=True).start()
env = {**os.environ, **{
    "LANE_" + name + "_DIR": str(root / subdir)
    for name, subdir in [("CONFIG", "config"), ("PROJECTS", "projects"), ("ASSETS", "assets"), ("CACHE", "cache")]
}, "LANE_PERF_REPORT_DIR": str(perf_report_dir), "LANE_DRAG_AUDIT_PATH": str(drag_audit_path), "LANE_DISABLE_STANDARD_ACP_PROBE": "1"}
print(f"Running real macOS E2E against fixture: {root}", flush=True)
rc = subprocess.call(["nsh", "test", "--target", "macos", *sys.argv[2:]], env=env)
if rc != 0:
    sys.exit(rc)

perf_files = sorted(perf_report_dir.glob("perf-*.json"))
if perf_files:
    print("Native macOS CADisplayLink perf gate:", flush=True)
    total_swaps = 0
    total_over33 = 0
    failures = []
    for pf in perf_files:
        d = json.loads(pf.read_text(encoding="utf-8"))
        phase = d.get("phase", pf.name)
        p50 = float(d.get("p50Ms", 999))
        p95 = float(d.get("p95Ms", 999))
        max_ms = float(d.get("maxMs", 999))
        over33 = int(d.get("over33ms", 999))
        freeze_ms = float(d.get("maxTransformFreezeMs", 0))
        freeze_over33 = int(d.get("transformFreezeOver33", 0))
        moved = int(d.get("transformMovedFrames", 0))
        swaps = int(d.get("stageSwapCompletes", 0))
        cam_calls = int(d.get("stageCamCalls", 0))
        end_zoom = float(d.get("endZoom", 0))
        total_swaps += swaps
        total_over33 += over33
        print(
            f"  {pf.name:26s} | fps={d.get('fps', 0):5.1f} | p50={p50:4.1f}ms p95={p95:4.1f}ms max={max_ms:4.1f}ms freeze={freeze_ms:4.1f}ms | "
            f">16ms:{d.get('over16ms', 0):3d} >33ms:{over33:2d} frz>33:{freeze_over33:2d} | cam={cam_calls:3d} swaps={swaps:2d} moved={moved:3d} endZoom={end_zoom*100:.0f}%",
            flush=True,
        )
        if d.get("metalActive"):
            vram_mb = float(d.get("metalVramBytes", 0)) / (1024.0 * 1024.0)
            print(
                f"    metal: draws={d.get('metalDrawCalls', 0)} gpu={d.get('metalGpuMsP50', 0):.2f}/{d.get('metalGpuMsP95', 0):.2f}ms "
                f"pres={d.get('metalPresentedP50Ms', 0):.1f}/{d.get('metalPresentedP95Ms', 0):.1f}ms "
                f"vis={d.get('metalVisibleFrames', 0)}f/{d.get('metalVisibleTiles', 0)}t "
                f"hits={d.get('metalTileHits', 0)} miss={d.get('metalTileMisses', 0)} vram={vram_mb:.1f}MB",
                flush=True,
            )
        if p50 > 18.0:
            failures.append(f"{pf.name}: p50={p50:.1f}ms > 18.0ms")
        if p95 > 22.0:
            failures.append(f"{pf.name}: p95={p95:.1f}ms > 22.0ms")
        if max_ms > 38.0:
            failures.append(f"{pf.name}: max={max_ms:.1f}ms > 38.0ms (slow={d.get('slowFrames', [])[:8]})")
        if freeze_ms > 40.0 or freeze_over33 > 1:
            failures.append(
                f"{pf.name}: transform freeze max={freeze_ms:.1f}ms >33ms={freeze_over33} (events={d.get('freezeEvents', [])[:8]})"
            )
        if moved < max(60, int(d.get("frames", 120)) // 2):
            failures.append(f"{pf.name}: transformMovedFrames={moved} too low (canvas stalled)")
        if phase == "pan" and over33 > 0:
            failures.append(f"{pf.name}: over33ms={over33} > 0 during pan (slow={d.get('slowFrames', [])[:8]})")
        if phase == "pinch-in":
            if cam_calls < 120:
                failures.append(f"{pf.name}: stageCamCalls={cam_calls} < 120")
            if end_zoom < 50.0:
                failures.append(f"{pf.name}: endZoom={end_zoom*100:.0f}% < 5000%")
    if total_over33 > 1:
        failures.append(f"total over33ms={total_over33} > 1 across all perf phases")
    if total_swaps > 28:
        failures.append(f"total stageSwapCompletes={total_swaps} > 28 (swap thrashing regression)")
    if failures:
        print("PERF GATE FAILED:\n  - " + "\n  - ".join(failures), file=sys.stderr, flush=True)
        sys.exit(1)
    print(f"PERF GATE PASSED ({len(perf_files)} phases, total swaps={total_swaps}, total >33ms={total_over33})", flush=True)
if drag_audit_path.is_file():
    audit = json.loads(drag_audit_path.read_text(encoding="utf-8"))
    if audit.get("viewportFound"):
        hijacking = audit.get("hijackingViews") or []
        if not audit.get("rootHasFileDrop") or hijacking or audit.get("winnerClass") != "NshView" or audit.get("bottomWinnerClass") != "NshView":
            print(f"DRAG AUDIT GATE FAILED: {json.dumps(audit)}", file=sys.stderr, flush=True)
            sys.exit(1)
        print(f"DRAG AUDIT GATE PASSED (winner={audit.get('winnerClass')}, bottomWinner={audit.get('bottomWinnerClass')}, hijacking=0)", flush=True)
sys.exit(0)
PY
echo "Captured screenshots:"
ls -lh "$ROOT_DIR/.e2e-shots/"
