#!/bin/sh
set -eu
exec python3 - "$@" <<'PY'
import argparse, base64, contextlib, json, math, os, pathlib, re, shutil, socket, struct, subprocess, sys, tempfile, time, urllib.parse, urllib.request

def find_chrome():
    override = os.environ.get("LANE_CHROME_BIN", "").strip()
    if override:
        expanded = os.path.expanduser(override)
        if os.access(expanded, os.X_OK):
            return expanded
        found = shutil.which(override)
        if found:
            return found
    for candidate in (
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ):
        if os.access(candidate, os.X_OK):
            return candidate
    for name in (
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "microsoft-edge",
        "microsoft-edge-stable",
        "brave-browser",
    ):
        found = shutil.which(name)
        if found:
            return found
    return ""

CHROME = find_chrome()

def bounded_int(lo, hi, msg, allow_auto=False):
    def parse(raw):
        if allow_auto and raw == "auto":
            return "auto"
        try:
            if lo <= (val := int(raw)) <= hi:
                return val
        except ValueError:
            pass
        raise argparse.ArgumentTypeError(msg)
    return parse

p = argparse.ArgumentParser(prog="render-design-frame.sh", usage="sh render-design-frame.sh FRAME.html WIDTH HEIGHT [--theme light|dark] [--tiles [MAX_H]] [--selector CSS] [--measure-only] [--json]")
p.add_argument("frame")
p.add_argument("width", type=bounded_int(1, 8192, "Width must be an integer from 1 to 8192."))
p.add_argument("height", type=bounded_int(1, 16384, 'Height must be "auto" or an integer from 1 to 16384.', True))
p.add_argument("--theme", choices=("light", "dark"), default="")
p.add_argument("--tiles", nargs="?", const=1400, default=None, type=bounded_int(1, 16384, "Tile height must be an integer from 1 to 16384."))
p.add_argument("--selector", default="")
p.add_argument("--measure-only", action="store_true")
p.add_argument("--json", dest="json_flag", action="store_true")
args = p.parse_args(sys.argv[1:])
frame_path = os.path.abspath(args.frame)
if not os.path.isfile(frame_path):
    print("Frame HTML does not exist.", file=sys.stderr); sys.exit(2)
if not CHROME or not os.access(CHROME, os.X_OK):
    print("Chrome or Chromium is not installed (or set LANE_CHROME_BIN).", file=sys.stderr); sys.exit(1)

class SimpleWS:
    def __init__(self, ws_url):
        u = urllib.parse.urlparse(ws_url)
        host, port, path = u.hostname or "127.0.0.1", u.port or 80, (u.path or "/") + (f"?{u.query}" if u.query else "")
        self.sock = socket.create_connection((host, port), timeout=20)
        self.sock.settimeout(20)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.sock.sendall(f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            if not (chunk := self.sock.recv(4096)):
                raise RuntimeError("WebSocket handshake failed")
            buf += chunk
        self.extra, self.next_id = buf.split(b"\r\n\r\n", 1)[1], 0

    def _read(self, n):
        out, self.extra = bytearray(self.extra[:n]), self.extra[n:]
        while len(out) < n:
            if not (chunk := self.sock.recv(min(n - len(out), 65536))):
                raise RuntimeError("WebSocket closed")
            out.extend(chunk)
        return bytes(out)

    def _send(self, opcode, data):
        mask, ln = os.urandom(4), len(data)
        hdr = bytes([0x80 | opcode]) + (bytes([0x80 | ln]) if ln < 126 else struct.pack("!BH", 0x80 | 126, ln) if ln < 65536 else struct.pack("!BQ", 0x80 | 127, ln)) + mask
        self.sock.sendall(hdr + bytes(b ^ mask[i & 3] for i, b in enumerate(data)))

    def call(self, method, params=None):
        self.next_id += 1
        cid, parts = self.next_id, []
        self._send(0x1, json.dumps({"id": cid, "method": method, "params": params or {}}).encode("utf-8"))
        while True:
            b1, b2 = self._read(2)
            fin, op, masked, ln = b1 & 0x80, b1 & 0x0F, b2 & 0x80, b2 & 0x7F
            ln = struct.unpack("!H", self._read(2))[0] if ln == 126 else struct.unpack("!Q", self._read(8))[0] if ln == 127 else ln
            mask = self._read(4) if masked else None
            payload = self._read(ln)
            if mask:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if op == 0x8:
                raise RuntimeError("WebSocket closed by browser")
            if op == 0x9:
                self._send(0xA, payload)
            elif op in (0x0, 0x1):
                parts.append(payload)
                if fin:
                    msg = json.loads(b"".join(parts).decode("utf-8", errors="replace"))
                    parts.clear()
                    if msg.get("id") == cid:
                        if "error" in msg:
                            raise RuntimeError(f"CDP {method} error: {msg['error']}")
                        return msg.get("result", {})

    def close(self):
        with contextlib.suppress(Exception): self.sock.close()

width, auto_height = args.width, args.height == "auto"
req_height = 900 if auto_height else args.height
tiles_h = args.tiles if args.tiles is not None else (1400 if (auto_height and not args.selector) else 0)
json_out = bool(args.theme or args.tiles is not None or args.selector or args.measure_only or args.json_flag or auto_height)
output_dir = tempfile.mkdtemp(prefix="lane-render.")
profile_dir, log_path = os.path.join(output_dir, "profile"), os.path.join(output_dir, "chrome.log")
log_f = proc = ws = None
try:
    log_f = open(log_path, "wb")
    chrome_cmd = [
        CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--disable-extensions", "--remote-debugging-port=0",
        f"--user-data-dir={profile_dir}", f"--window-size={max(width, 500)},{min(max(req_height, 600), 4096)}",
    ]
    if sys.platform.startswith("linux") and os.environ.get("LANE_CHROME_NO_SANDBOX"):
        chrome_cmd.append("--no-sandbox")
    chrome_cmd.append("about:blank")
    proc = subprocess.Popen(chrome_cmd, stdout=log_f, stderr=log_f)
    port, deadline = None, time.time() + 12.0
    while time.time() < deadline and proc.poll() is None:
        if m := re.search(r"DevTools listening on ws://127\.0\.0\.1:(\d+)/", pathlib.Path(log_path).read_text(errors="ignore")):
            port = int(m.group(1))
            break
        time.sleep(0.05)
    if not port:
        raise RuntimeError("Chrome DevTools port did not start")
    targets = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=5).read().decode())
    page = next((t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")), None)
    if not page:
        raise RuntimeError("No page target found in headless Chrome")

    ws = SimpleWS(page["webSocketDebuggerUrl"])
    ws.call("Page.enable")
    ws.call("Runtime.enable")
    ws.call("Emulation.setDeviceMetricsOverride", {"width": width, "height": min(max(req_height, 600), 4096), "deviceScaleFactor": 2 if width <= 900 else 1, "mobile": width <= 500})
    if args.theme:
        ws.call("Emulation.setEmulatedMedia", {"features": [{"name": "prefers-color-scheme", "value": args.theme}]})
    ws.call("Page.navigate", {"url": pathlib.Path(frame_path).resolve().as_uri()})

    wait_js = f"""(async () => {{
      const s = Date.now(), theme = {json.dumps(args.theme)}, sel = {json.dumps(args.selector)};
      while (document.readyState !== 'complete' && Date.now() - s < 2500) await new Promise(r => setTimeout(r, 30));
      if (theme) {{ document.documentElement.setAttribute('data-theme', theme); if (document.body) document.body.setAttribute('data-theme', theme); }}
      if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 1200))]);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const d = document.documentElement, b = document.body;
      const scrollHeight = Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0, b ? Math.ceil(b.getBoundingClientRect().height) : 0);
      const scrollWidth = Math.max(d ? d.scrollWidth : 0, b ? b.scrollWidth : 0);
      const el = sel ? document.querySelector(sel) : null, r = el && el.getBoundingClientRect();
      const selRect = !sel ? null : r ? {{ x: Math.max(0, Math.floor(r.left + window.scrollX)), y: Math.max(0, Math.floor(r.top + window.scrollY)), width: Math.max(1, Math.ceil(r.width)), height: Math.max(1, Math.ceil(r.height)), found: true }} : {{ found: false }};
      return {{ scrollHeight, scrollWidth, selRect }};
    }})()"""
    metrics = (ws.call("Runtime.evaluate", {"expression": wait_js, "awaitPromise": True, "returnByValue": True}).get("result") or {}).get("value") or {}
    scroll_h, scroll_w, sel_rect = int(metrics.get("scrollHeight") or req_height), int(metrics.get("scrollWidth") or width), metrics.get("selRect")
    target_h, files = (scroll_h if auto_height else req_height), []

    def capture(x, y, w, h, name, fmt="png", quality=None):
        params = {"format": fmt, "fromSurface": True, "captureBeyondViewport": True, "clip": {"x": x, "y": y, "width": w, "height": h, "scale": 1}}
        if quality is not None:
            params["quality"] = quality
        out_path = os.path.join(output_dir, name)
        pathlib.Path(out_path).write_bytes(base64.b64decode(ws.call("Page.captureScreenshot", params)["data"]))
        files.append(out_path)

    if not args.measure_only:
        if args.selector:
            if not sel_rect or not sel_rect.get("found"):
                raise RuntimeError(f"Selector not found: {args.selector}")
            cx, cy = max(0, sel_rect["x"] - 16), max(0, sel_rect["y"] - 16)
            capture(cx, cy, max(1, min(width - cx, sel_rect["width"] + 32)), max(1, min(max(scroll_h, target_h) - cy, sel_rect["height"] + 32)), "section.png")
        elif tiles_h > 0 and target_h > tiles_h:
            for idx in range(math.ceil(target_h / float(tiles_h))):
                if (h := min(tiles_h, target_h - idx * tiles_h)) > 0:
                    capture(0, idx * tiles_h, width, h, f"tile-{idx}.jpg", fmt="jpeg", quality=88)
        else:
            capture(0, 0, width, target_h, "frame.png")

    if json_out:
        out = {"width": width, "height": target_h, "scrollHeight": scroll_h, "scrollWidth": scroll_w, "theme": args.theme or "default", "files": files}
        if sel_rect is not None:
            out["selectorRect"] = sel_rect
        print(json.dumps(out))
    else:
        for f in files:
            print(f)
finally:
    if ws: ws.close()
    if proc:
        with contextlib.suppress(Exception): proc.terminate(); proc.wait(timeout=2)
        if proc.poll() is None:
            with contextlib.suppress(Exception): proc.kill()
    if log_f: log_f.close()
    shutil.rmtree(profile_dir, ignore_errors=True)
    with contextlib.suppress(OSError): os.remove(log_path)
PY
