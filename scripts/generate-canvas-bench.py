#!/usr/bin/env python3
"""Deterministic 1,000-frame Lane canvas benchmark project generator.

Generates valid Lane projects (manifest.json, _system/tokens.css, pages/*.html)
in two reproducible modes:
  - dense: 1,000 x 720x400 frames in a 32x32 grid (all 1,000 fit at 5% zoom).
  - mixed: 1,000 x 1440x{900,1600,5100} frames exercising short, cutoff-height,
           and giant artboards across 32 masonry columns.

Every frame has distinct deterministic colors, crisp 1px vertical resolution bars
(repeating-linear-gradient), crisp typography ("ffi 10.75"), and interactive
<button> and <input> elements for objective sharpness and hit-test verification.
"""

from __future__ import annotations

import argparse
import colorsys
import json
import math
import pathlib
import shutil
import sys
from typing import Any

DEFAULT_UPDATED = "2026-12-07T00:00:00.000Z"

# Length-5 pattern is coprime to 32 columns so every column gets a balanced mix
# of short (900), cutoff-height (1600), and giant (5100) frames, while the first
# three frames immediately present all three height classes.
MIXED_HEIGHT_PATTERN = (900, 1600, 5100, 900, 1600)

TOKENS_CSS = """/* Lane palette: start */
:root, html[data-theme="light"], .theme-light {
  --color-bg: #FFFFFF;
  --color-surface-1: #F7F8FA;
  --color-text-primary: #111114;
  --color-text-secondary: #525560;
  --color-accent: #2563EB;
}
html[data-theme="dark"], .dark, .theme-dark {
  --color-bg: #111114;
  --color-surface-1: #1A1B1F;
  --color-text-primary: #F2F3F7;
  --color-text-secondary: #A1A5B2;
  --color-accent: #60A5FA;
}
/* Lane palette: end */
"""


def rgb_hex(r: float, g: float, b: float) -> str:
    return "#{:02X}{:02X}{:02X}".format(
        max(0, min(255, int(round(r * 255)))),
        max(0, min(255, int(round(g * 255)))),
        max(0, min(255, int(round(b * 255)))),
    )


def frame_palette(index: int) -> dict[str, str]:
    """Return high-contrast deterministic colors unique to each frame index."""
    # Golden angle guarantees adjacent frames in both rows and columns differ sharply.
    hue = ((index * 137.50776405003785) % 360.0) / 360.0
    sat_accent = 0.72 + 0.14 * ((index % 3) / 2.0)
    light_accent = 0.42 + 0.08 * (((index // 3) % 3) / 2.0)
    accent = rgb_hex(*colorsys.hls_to_rgb(hue, light_accent, sat_accent))
    tint = rgb_hex(*colorsys.hls_to_rgb(hue, 0.94, 0.58))
    border = rgb_hex(*colorsys.hls_to_rgb(hue, 0.78, 0.52))
    deep = rgb_hex(*colorsys.hls_to_rgb(hue, 0.24, 0.68))
    return {
        "accent": accent,
        "tint": tint,
        "border": border,
        "deep": deep,
        "hue_deg": f"{hue * 360.0:.1f}",
    }


def height_class_label(height: int) -> str:
    if height >= 4000:
        return "giant"
    if height >= 1400:
        return "cutoff"
    return "short"


def render_frame_html(
    *,
    frame_id: str,
    title: str,
    mode: str,
    index: int,
    total: int,
    row: int,
    col: int,
    width: int,
    height: int,
    x: int,
    y: int,
) -> str:
    pal = frame_palette(index)
    h_class = height_class_label(height)
    compact = width <= 800 and height <= 500

    extra_sections: list[str] = []
    if height > 900:
        section_step = 450
        band_y = 450
        band_idx = 1
        while band_y < height - 180:
            extra_sections.append(
                f"""    <section class="band" data-band="{band_idx}" style="top:{band_y}px">
      <div class="band-head">
        <span class="pill">y={band_y}px · band {band_idx}</span>
        <span class="specimen-inline">ffi 10.75 · {frame_id} · {width}×{height}</span>
        <button type="button" class="band-btn" id="band-btn-{frame_id}-{band_idx}" data-clicks="0">Ping #{band_idx}</button>
      </div>
      <div class="res-bar-1px" aria-label="1px vertical resolution bars"></div>
    </section>"""
            )
            band_y += section_step
            band_idx += 1

    extra_html = "\n".join(extra_sections)
    footer_html = (
        f"""  <footer class="bottom-marker">
    <span>BOTTOM {frame_id} · y={height}px · ffi 10.75</span>
    <div class="res-bar-1px compact"></div>
  </footer>"""
        if height > 900
        else ""
    )

    pad = "16px 20px" if compact else "28px 36px"
    hero_size = "32px" if compact else "52px"
    body_size = "13px" if compact else "15px"

    return f"""<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width={width}, initial-scale=1" />
  <title>{title}</title>
  <link rel="stylesheet" href="../_system/tokens.css" />
  <style>
    :root {{
      --bench-accent: {pal["accent"]};
      --bench-tint: {pal["tint"]};
      --bench-border: {pal["border"]};
      --bench-deep: {pal["deep"]};
    }}
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0;
      padding: 0;
      width: {width}px;
      height: {height}px;
      overflow: hidden;
      background: var(--bench-tint);
      color: #111114;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
      -webkit-font-smoothing: antialiased;
      font-variant-numeric: tabular-nums;
      position: relative;
    }}
    .shell {{
      width: 100%;
      height: 100%;
      padding: {pad};
      border: 4px solid var(--bench-accent);
      display: flex;
      flex-direction: column;
      gap: {"12px" if compact else "20px"};
    }}
    .topbar {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: {"8px 12px" if compact else "12px 16px"};
      background: var(--bench-accent);
      color: #FFFFFF;
      border-radius: 8px;
      font-weight: 600;
      font-size: {body_size};
    }}
    .meta {{
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-size: {"11px" if compact else "13px"};
      opacity: 0.94;
    }}
    .card {{
      background: #FFFFFF;
      border: 1px solid var(--bench-border);
      border-radius: 10px;
      padding: {"12px 14px" if compact else "20px 24px"};
      display: flex;
      flex-direction: column;
      gap: {"10px" if compact else "14px"};
    }}
    .specimen-row {{
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }}
    .specimen-lg {{
      margin: 0;
      font-size: {hero_size};
      line-height: 1.05;
      letter-spacing: -0.02em;
      font-weight: 700;
      color: var(--bench-deep);
    }}
    .specimen-scales {{
      display: flex;
      align-items: baseline;
      gap: 14px;
      color: #111114;
    }}
    .s16 {{ font-size: 16px; font-weight: 600; }}
    .s11 {{ font-size: 11px; font-weight: 500; }}
    .s9 {{ font-size: 9px; font-weight: 500; }}
    .res-group {{
      display: flex;
      flex-direction: column;
      gap: 4px;
    }}
    .res-bar-1px {{
      width: 100%;
      height: {"22px" if compact else "28px"};
      border: 1px solid #111114;
      background-image: repeating-linear-gradient(
        90deg,
        #111114 0px,
        #111114 1px,
        #FFFFFF 1px,
        #FFFFFF 2px
      );
    }}
    .res-bar-1px.compact {{
      height: 14px;
    }}
    .res-bar-2px {{
      width: 100%;
      height: 10px;
      border: 1px solid var(--bench-deep);
      background-image: repeating-linear-gradient(
        90deg,
        var(--bench-accent) 0px,
        var(--bench-accent) 2px,
        #FFFFFF 2px,
        #FFFFFF 4px
      );
    }}
    .controls {{
      display: flex;
      align-items: center;
      gap: 10px;
    }}
    .bench-btn, .band-btn {{
      appearance: none;
      border: 1px solid var(--bench-deep);
      background: var(--bench-accent);
      color: #FFFFFF;
      border-radius: 6px;
      padding: {"7px 12px" if compact else "9px 16px"};
      font-size: {body_size};
      font-weight: 600;
      cursor: pointer;
    }}
    .bench-btn:active, .band-btn:active {{
      transform: scale(0.98);
    }}
    .bench-input {{
      flex: 1;
      min-width: 120px;
      height: {"32px" if compact else "38px"};
      padding: 0 10px;
      border: 1px solid var(--bench-border);
      border-radius: 6px;
      background: #FFFFFF;
      color: #111114;
      font-size: {body_size};
    }}
    .status {{
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-size: 11px;
      color: var(--bench-deep);
      padding: 4px 8px;
      border-radius: 4px;
      background: var(--bench-tint);
      border: 1px solid var(--bench-border);
      white-space: nowrap;
    }}
    .band {{
      position: absolute;
      left: 36px;
      right: 36px;
      padding: 14px 16px;
      background: #FFFFFF;
      border: 1px solid var(--bench-border);
      border-left: 5px solid var(--bench-accent);
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }}
    .band-head {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
    }}
    .pill {{
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-weight: 600;
      color: var(--bench-deep);
    }}
    .specimen-inline {{
      font-weight: 600;
      color: #111114;
    }}
    .bottom-marker {{
      position: absolute;
      left: 36px;
      right: 36px;
      bottom: 24px;
      padding: 12px 16px;
      background: var(--bench-deep);
      color: #FFFFFF;
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-size: 13px;
      font-weight: 600;
    }}
  </style>
</head>
<body data-frame-id="{frame_id}" data-mode="{mode}" data-size="{width}x{height}" data-height-class="{h_class}">
  <main class="shell">
    <header class="topbar">
      <span>{title} · {h_class.upper()}</span>
      <span class="meta">#{index + 1}/{total} · r{row:02d}c{col:02d} · {width}×{height} @ ({x},{y})</span>
    </header>
    <section class="card">
      <div class="specimen-row">
        <h1 class="specimen-lg">ffi 10.75</h1>
        <div class="specimen-scales">
          <span class="s16">ffi 10.75</span>
          <span class="s11">ffi 10.75 · H{pal["hue_deg"]}</span>
          <span class="s9">ffi 10.75 · {frame_id}</span>
        </div>
      </div>
      <div class="res-group">
        <div class="res-bar-1px" aria-label="1px vertical resolution bars"></div>
        <div class="res-bar-2px" aria-label="2px accent resolution bars"></div>
      </div>
      <div class="controls">
        <button type="button" class="bench-btn" id="btn-{frame_id}" data-clicks="0">Tap {frame_id}</button>
        <input type="text" class="bench-input" id="input-{frame_id}" value="" placeholder="Type in {frame_id} (ffi 10.75)" aria-label="Input for {frame_id}" />
        <span class="status" id="status-{frame_id}" data-clicks="0" data-value="">clicks=0</span>
      </div>
    </section>
{extra_html}
  </main>
{footer_html}
  <script>
    (function () {{
      var btn = document.getElementById("btn-{frame_id}");
      var inp = document.getElementById("input-{frame_id}");
      var status = document.getElementById("status-{frame_id}");
      var clicks = 0;
      function sync() {{
        var val = inp ? inp.value : "";
        if (status) {{
          status.dataset.clicks = String(clicks);
          status.dataset.value = val;
          status.textContent = "clicks=" + clicks + (val ? " val=" + val : "");
        }}
      }}
      if (btn) {{
        btn.addEventListener("click", function () {{
          clicks += 1;
          btn.dataset.clicks = String(clicks);
          sync();
        }});
      }}
      if (inp) {{
        inp.addEventListener("input", sync);
      }}
      document.querySelectorAll(".band-btn").forEach(function (b) {{
        b.addEventListener("click", function () {{
          var next = Number(b.dataset.clicks || "0") + 1;
          b.dataset.clicks = String(next);
          b.textContent = "Hit " + next;
        }});
      }});
    }})();
  </script>
</body>
</html>
"""


def build_frames(mode: str, count: int, cols: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    min_x = 0
    min_y = 0
    max_x = 0
    max_y = 0

    if mode == "dense":
        width, height = 720, 400
        # 32 columns x (720 + 48) = 24,528px wide; 32 rows x (400 + 56) = 14,536px tall.
        # At 5% zoom: 1,226px x 727px -> all 1,000 frames fit simultaneously in 1440x900!
        gap_x, gap_y = 48, 56
        step_x = width + gap_x
        step_y = height + gap_y
        for idx in range(count):
            row = idx // cols
            col = idx % cols
            x = col * step_x
            y = row * step_y
            frame_id = f"dense-{idx + 1:04d}"
            title = f"Dense {idx + 1:04d}"
            frames.append(
                {
                    "id": frame_id,
                    "page": "page-1",
                    "title": title,
                    "file": f"pages/{frame_id}.html",
                    "device": "web",
                    "profile": "web",
                    "width": width,
                    "height": height,
                    "x": x,
                    "y": y,
                    "round": 1,
                    "variant": None,
                    "flow": f"row-{row + 1:02d}",
                    "order": col + 1,
                    "references": [],
                    "adopted": [],
                    "notes": f"Deterministic dense benchmark frame {idx + 1}/{count} (720x400).",
                    "status": "draft",
                    "hidden": False,
                    "locked": False,
                    "_meta": {"index": idx, "row": row + 1, "col": col + 1},
                }
            )
            max_x = max(max_x, x + width)
            max_y = max(max_y, y + height)
    elif mode == "mixed":
        width = 1440
        gap_x, gap_y = 120, 120
        step_x = width + gap_x
        col_y = [0] * cols
        height_counts: dict[int, int] = {900: 0, 1600: 0, 5100: 0}
        for idx in range(count):
            row = idx // cols
            col = idx % cols
            height = MIXED_HEIGHT_PATTERN[idx % len(MIXED_HEIGHT_PATTERN)]
            height_counts[height] += 1
            x = col * step_x
            y = col_y[col]
            col_y[col] += height + gap_y
            h_class = height_class_label(height)
            frame_id = f"mixed-{idx + 1:04d}-{h_class}"
            title = f"Mixed {idx + 1:04d} ({height})"
            frames.append(
                {
                    "id": frame_id,
                    "page": "page-1",
                    "title": title,
                    "file": f"pages/{frame_id}.html",
                    "device": "web",
                    "profile": "web",
                    "width": width,
                    "height": height,
                    "x": x,
                    "y": y,
                    "round": 1,
                    "variant": h_class,
                    "flow": f"col-{col + 1:02d}",
                    "order": row + 1,
                    "references": [],
                    "adopted": [],
                    "notes": f"Deterministic mixed benchmark frame {idx + 1}/{count} (1440x{height}, {h_class}).",
                    "status": "draft",
                    "hidden": False,
                    "locked": False,
                    "_meta": {"index": idx, "row": row + 1, "col": col + 1},
                }
            )
            max_x = max(max_x, x + width)
            max_y = max(max_y, y + height)
    else:
        raise ValueError(f"Unsupported mode: {mode}")

    world_w = max_x - min_x
    world_h = max_y - min_y
    # Approximate fit zoom for a 1440x900 window with Lane's (padX=72, padY=64) fit margins.
    fit_zoom_1440x900 = min(
        (1440 - 144) / max(400, world_w),
        (866 - 128) / max(400, world_h),
    )
    stats: dict[str, Any] = {
        "mode": mode,
        "count": count,
        "cols": cols,
        "rows": math.ceil(count / cols),
        "worldWidth": world_w,
        "worldHeight": world_h,
        "fitZoom1440x900": round(fit_zoom_1440x900, 5),
    }
    if mode == "mixed":
        stats["heightCounts"] = height_counts
    return frames, stats


BENCH_MARKER = ".lane-bench-generated"


def _validate_target_dir(out_dir: pathlib.Path, *, force: bool) -> None:
    if not out_dir.exists():
        return
    if not out_dir.is_dir():
        raise SystemExit(f"Refusing to overwrite non-directory path: {out_dir}")
    entries = list(out_dir.iterdir())
    if not entries:
        return
    marker = out_dir / BENCH_MARKER
    if not force:
        raise SystemExit(
            f"Refusing to overwrite non-empty directory without --force: {out_dir}"
        )
    if not marker.is_file():
        raise SystemExit(
            f"Refusing to delete {out_dir}: missing generator marker {BENCH_MARKER}. "
            "Pass an empty/new directory to protect real projects."
        )


def generate_project(
    *,
    mode: str,
    out_dir: pathlib.Path,
    count: int,
    cols: int,
    updated: str,
    force: bool,
) -> dict[str, Any]:
    _validate_target_dir(out_dir, force=force)
    if force and out_dir.exists() and (out_dir / BENCH_MARKER).is_file():
        shutil.rmtree(out_dir)

    pages_dir = out_dir / "pages"
    system_dir = out_dir / "_system"
    pages_dir.mkdir(parents=True, exist_ok=True)
    system_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / BENCH_MARKER).write_text("lane-canvas-bench-v1\n", encoding="utf-8")
    (system_dir / "tokens.css").write_text(TOKENS_CSS, encoding="utf-8")

    raw_frames, stats = build_frames(mode=mode, count=count, cols=cols)
    manifest_frames: list[dict[str, Any]] = []
    total_html_bytes = 0

    for entry in raw_frames:
        meta = entry.pop("_meta")
        html = render_frame_html(
            frame_id=entry["id"],
            title=entry["title"],
            mode=mode,
            index=meta["index"],
            total=count,
            row=meta["row"],
            col=meta["col"],
            width=entry["width"],
            height=entry["height"],
            x=entry["x"],
            y=entry["y"],
        )
        encoded = html.encode("utf-8")
        total_html_bytes += len(encoded)
        (out_dir / entry["file"]).write_bytes(encoded)
        manifest_frames.append(entry)

    if mode == "dense":
        name = f"Bench Dense ({count})"
        summary = (
            f"Deterministic {count}-frame dense canvas benchmark "
            f"(720x400 in {cols}x{stats['rows']} grid; fits in viewport at 5% zoom)."
        )
    else:
        name = f"Bench Mixed ({count})"
        summary = (
            f"Deterministic {count}-frame mixed-height canvas benchmark "
            f"(1440x{{900,1600,5100}} exercising short, cutoff-height, and giant frames)."
        )

    manifest = {
        "name": name,
        "summary": summary,
        "rounds": None,
        "updated": updated,
        "pages": [{"id": "page-1", "title": "Page 1"}],
        "frames": manifest_frames,
    }
    manifest_bytes = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    (out_dir / "manifest.json").write_bytes(manifest_bytes)

    stats["projectDir"] = str(out_dir)
    stats["manifestBytes"] = len(manifest_bytes)
    stats["totalHtmlBytes"] = total_html_bytes
    return stats


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate deterministic 1,000-frame Lane canvas benchmark projects."
    )
    parser.add_argument(
        "--mode",
        choices=("dense", "mixed", "both"),
        default="both",
        help="Benchmark layout mode (default: both).",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=1000,
        help="Number of frames to generate per project (default: 1000).",
    )
    parser.add_argument(
        "--cols",
        type=int,
        default=32,
        help="Number of grid/masonry columns (default: 32).",
    )
    parser.add_argument(
        "--projects-dir",
        type=pathlib.Path,
        help="Root projects directory; writes <projects-dir>/bench-<mode> (or --slug).",
    )
    parser.add_argument(
        "--out",
        type=pathlib.Path,
        help="Exact output project directory (only valid with --mode dense or --mode mixed).",
    )
    parser.add_argument(
        "--slug",
        help="Override project slug under --projects-dir (only valid with single mode).",
    )
    parser.add_argument(
        "--updated",
        default=DEFAULT_UPDATED,
        help=f"Deterministic ISO-8601 manifest timestamp (default: {DEFAULT_UPDATED}).",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Replace an existing benchmark directory (requires .lane-bench-generated marker).",
    )
    args = parser.parse_args(argv)
    if args.count < 1:
        parser.error("--count must be >= 1")
    if args.cols < 1:
        parser.error("--cols must be >= 1")
    if args.out and args.projects_dir:
        parser.error("Pass either --out or --projects-dir, not both.")
    if not args.out and not args.projects_dir:
        parser.error("Either --projects-dir or --out is required.")
    if args.mode == "both" and (args.out or args.slug):
        parser.error("--out and --slug require a single --mode (dense or mixed).")
    if args.slug is not None:
        if (
            not args.slug
            or "/" in args.slug
            or "\\" in args.slug
            or args.slug in (".", "..")
            or ".." in pathlib.PurePosixPath(args.slug).parts
        ):
            parser.error(f"Invalid --slug (must be a single directory name): {args.slug!r}")
    return args


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    modes = ("dense", "mixed") if args.mode == "both" else (args.mode,)
    results: list[dict[str, Any]] = []
    for mode in modes:
        if args.out:
            target = args.out.resolve()
        else:
            root = args.projects_dir.resolve()
            slug = args.slug or f"bench-{mode}"
            target = (root / slug).resolve()
            try:
                target.relative_to(root)
            except ValueError as exc:
                raise SystemExit(f"Resolved --slug escapes --projects-dir: {target}") from exc
            if target == root:
                raise SystemExit(f"Resolved --slug must be a subdirectory of --projects-dir: {target}")
        stats = generate_project(
            mode=mode,
            out_dir=target,
            count=args.count,
            cols=args.cols,
            updated=args.updated,
            force=args.force,
        )
        results.append(stats)
    print(json.dumps(results if len(results) > 1 else results[0], indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
