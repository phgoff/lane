import {
  Canvas,
  cleanup,
  colorScheme,
  effect,
  lifecycle,
  reduceMotion,
  signal,
  token,
} from "nsh";
import type { IconTone } from "./Icons";
import { isLinuxOs } from "./platform";
import {
  MODE_FRAMES,
  type OrbSize,
  type OrbState,
  paintFrame,
  parseTint,
  resolvePreset,
  scaleCounts,
  scaleRadii,
} from "./thinking-orbs-engine";

export type { OrbState };

export function ThinkingOrb(props: {
  active: boolean;
  size?: number;
  state?: OrbState;
  speed?: number;
  color?: string;
  tone?: IconTone;
  dots?: number;
  dotSize?: number;
}) {
  const sz = () => props.size ?? 16;
  const seconds = signal(0.6);

  effect(() => {
    const active = props.active;
    const reduced = reduceMotion();
    const bg = lifecycle() === "background";
    if (!active || reduced || bg) {
      seconds.set(0.6);
      return;
    }

    let raf = 0;
    let cancelled = false;
    const minFrameMs = isLinuxOs() ? 50 : 0;
    let lastPaintMs = 0;
    const tick = () => {
      if (cancelled) return;
      const now = performance.now();
      if (minFrameMs === 0 || now - lastPaintMs >= minFrameMs) {
        lastPaintMs = now;
        seconds.set(now / 1000);
      }
      raf = requestAnimationFrame(tick);
    };
    const startNow = performance.now();
    lastPaintMs = startNow;
    seconds.set(startNow / 1000);
    raf = requestAnimationFrame(tick);
    cleanup(() => {
      cancelled = true;
      cancelAnimationFrame(raf);
    });
  });

  return (
    <Canvas
      style={{
        width: sz(),
        height: sz(),
      }}
      draw={(cx, canvasSize) => {
        const dark = colorScheme() === "dark";
        const box = Math.max(1, Math.min(canvasSize.width, canvasSize.height));
        let presetSize: OrbSize = 20;
        if (box > 44) presetSize = 64;
        else if (box > 24) presetSize = 32;
        const resolved = resolvePreset(props.state ?? "working", presetSize);

        let opts = resolved.opts;
        if (props.dots !== undefined && props.dots !== 1) {
          opts = scaleCounts(opts, Math.max(0.1, props.dots));
        }
        const autoBoost = box < 18 ? Math.min(1.28, (20 / Math.max(12, box)) * 0.92) : 1;
        const dotScale = (props.dotSize ?? 1) * autoBoost;
        if (dotScale !== 1) {
          opts = scaleRadii(opts, Math.max(0.1, dotScale));
        }

        const tSec = seconds() * resolved.speed * (props.speed ?? 1);
        const frame = MODE_FRAMES[resolved.mode](presetSize, tSec, opts);
        const tintColor = props.color ?? (props.tone ? token(props.tone) : undefined);
        const tint = parseTint(tintColor);

        const scale = box / presetSize;
        cx.save();
        cx.scale(scale, scale);
        paintFrame(cx, frame, dark, tint);
        cx.restore();
      }}
    />
  );
}
