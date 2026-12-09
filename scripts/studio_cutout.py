#!/usr/bin/env python3
"""Studio-grade local image pipeline: Metal Real-ESRGAN upscale -> BiRefNet alpha matte -> pymatting foreground unmix."""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image


def find_realesrgan() -> str | None:
    candidates = [
        os.path.expanduser("~/.local/bin/realesrgan-ncnn-vulkan"),
        shutil.which("realesrgan-ncnn-vulkan") or "",
    ]
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def upscale_metal(in_path: Path, scale: int, tmp_dir: Path) -> Path:
    if scale <= 1:
        return in_path
    binary = find_realesrgan()
    if not binary:
        return in_path

    img = Image.open(in_path).convert("RGB")
    orig_w, orig_h = img.size
    if max(orig_w, orig_h) >= 1800:
        return in_path

    raw_rgb = tmp_dir / "pre_upscale.png"
    img.save(raw_rgb, "PNG")
    out_up = tmp_dir / "upscaled.png"

    # realesrgan-x4plus runs cleanly on Apple Metal GPU; supersample 4x then Lanczos to exact target scale (e.g. 2x).
    proc = subprocess.run(
        [binary, "-i", str(raw_rgb), "-o", str(out_up), "-n", "realesrgan-x4plus", "-f", "png"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=60,
    )
    if proc.returncode != 0 or not out_up.is_file():
        return in_path

    up_img = Image.open(out_up).convert("RGB")
    target_w = min(2400, orig_w * scale)
    target_h = min(2400, orig_h * scale)
    if up_img.size != (target_w, target_h):
        up_img = up_img.resize((target_w, target_h), Image.Resampling.LANCZOS)
        up_img.save(out_up, "PNG")
    return out_up


def cutout_birefnet(in_path: Path, out_path: Path, model_name: str, upscale: int) -> None:
    from pymatting import estimate_foreground_ml
    from rembg import new_session, remove

    with tempfile.TemporaryDirectory(prefix="lane-cutout-") as tmp:
        tmp_dir = Path(tmp)
        work_path = upscale_metal(in_path, upscale, tmp_dir) if upscale > 1 else in_path

        src = Image.open(work_path).convert("RGB")
        session = new_session(model_name)
        mask_img = remove(src, session=session, only_mask=True, post_process_mask=True)
        if mask_img.size != src.size:
            mask_img = mask_img.resize(src.size, Image.Resampling.LANCZOS)

        alpha = np.asarray(mask_img.convert("L"), dtype=np.float64) / 255.0
        alpha = np.where(alpha < 0.02, 0.0, alpha)
        alpha = np.where(alpha > 0.985, 1.0, alpha)

        # True multi-level foreground color estimation removes white/gray edge halos on OLED dark mode.
        rgb = np.asarray(src, dtype=np.float64) / 255.0
        fg = estimate_foreground_ml(rgb, alpha, n_small_iterations=10, n_big_iterations=2)
        fg = np.clip(fg, 0.0, 1.0)

        rgba = np.empty((src.height, src.width, 4), dtype=np.uint8)
        rgba[..., :3] = np.round(fg * 255.0).astype(np.uint8)
        rgba[..., 3] = np.round(np.clip(alpha, 0.0, 1.0) * 255.0).astype(np.uint8)
        Image.fromarray(rgba, mode="RGBA").save(out_path, "PNG")


def upscale_only(in_path: Path, out_path: Path, upscale: int) -> None:
    with tempfile.TemporaryDirectory(prefix="lane-upscale-") as tmp:
        tmp_dir = Path(tmp)
        up = upscale_metal(in_path, upscale, tmp_dir)
        shutil.copyfile(up, out_path)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--model", default="birefnet-general")
    parser.add_argument("--upscale", type=int, default=2, choices=[1, 2, 4])
    parser.add_argument("--upscale-only", action="store_true")
    args = parser.parse_args()

    if args.upscale_only:
        upscale_only(args.input, args.output, args.upscale)
    else:
        cutout_birefnet(args.input, args.output, args.model, args.upscale)
    return 0


if __name__ == "__main__":
    sys.exit(main())
