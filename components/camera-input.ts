import { cleanup, type Point } from "nsh";
import { nativeCursorInView } from "../bridge/core";
import { parseWebViewMessage, type WebViewMessage } from "../store/webview-bridge";

export type CameraWebViewMessage = Extract<
  WebViewMessage,
  { type: "design:wheel" | "design:pinch" | "design:space" }
>;

export function assertNever(value: never): never {
  throw new Error(`Unexpected variant: ${JSON.stringify(value)}`);
}

export function wheelZoomFactor(deltaY: number, lines: boolean): number {
  const scaled = deltaY * (lines ? 0.05 : 0.004);
  return Math.exp(-Math.max(-0.2, Math.min(0.2, scaled)));
}

export function nativePinchRatio(delta: number): number {
  const step = Math.max(-0.25, Math.min(0.25, delta));
  return !Number.isFinite(step) || Math.abs(step) < 0.0005 ? 1 : Math.exp(step);
}

export function isValidPinchRatio(ratio: number): boolean {
  return Number.isFinite(ratio) && ratio > 0 && Math.abs(ratio - 1) > 0.001;
}

export function isZoomWheelModifier(mods: {
  control?: boolean; platform?: boolean; alt?: boolean;
  ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean;
}): boolean {
  return Boolean(mods.control || mods.platform || mods.alt || mods.ctrlKey || mods.metaKey || mods.altKey);
}

export function resolveCursorFocalPoint(viewTestId: string, fallback: () => Point | null): Point | null {
  return nativeCursorInView(viewTestId) ?? fallback();
}

export function parseCameraWebViewMessage(raw: string): CameraWebViewMessage | null {
  if (!raw.includes("design:wheel") && !raw.includes("design:pinch") && !raw.includes("design:space")) {
    return null;
  }
  const msg = parseWebViewMessage(raw);
  if (msg && (msg.type === "design:wheel" || msg.type === "design:pinch" || msg.type === "design:space")) {
    return msg;
  }
  return null;
}

export function createGestureDisplayLink(step: (now: number) => boolean) {
  let frameId: number | undefined;
  const tick = () => {
    frameId = undefined;
    if (step(Date.now())) frameId = requestAnimationFrame(tick);
  };
  const stop = () => {
    if (frameId !== undefined) { cancelAnimationFrame(frameId); frameId = undefined; }
  };
  const ensure = () => { if (frameId === undefined) frameId = requestAnimationFrame(tick); };
  cleanup(stop);
  return { ensure, stop };
}

export function createGestureIdleWatcher(
  idleMs: number,
  isHeld: () => boolean,
  onIdle: () => void,
) {
  let idleUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    idleUntil = 0;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  };
  const schedule = (delayMs: number) => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (idleUntil === 0) return;
      const remaining = idleUntil - Date.now();
      if (remaining > 8 || isHeld()) { schedule(Math.max(16, remaining)); return; }
      idleUntil = 0;
      onIdle();
    }, delayMs);
  };
  const bump = () => { idleUntil = Date.now() + idleMs; schedule(idleMs); };
  const poll = (now: number) => {
    if (idleUntil > 0 && !isHeld() && now >= idleUntil) { clear(); onIdle(); return true; }
    return false;
  };
  cleanup(clear);
  return { get active() { return idleUntil > 0; }, bump, clear, poll };
}

export function createThrottledPublisher<T>(intervalMs: number, initial: T, publish: (value: T) => void) {
  let lastPublished = initial;
  let lastAt = 0;
  let pending = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const flush = (value: T = pending) => {
    pending = value;
    stop();
    if (Object.is(value, lastPublished)) return;
    lastPublished = value;
    lastAt = Date.now();
    publish(value);
  };
  const schedule = (value: T) => {
    pending = value;
    if (Object.is(value, lastPublished)) return;
    const elapsed = Date.now() - lastAt;
    if (elapsed >= intervalMs) flush(value);
    else if (timer === undefined) timer = setTimeout(() => flush(pending), intervalMs - elapsed);
  };
  cleanup(stop);
  return { schedule, flush, stop };
}
