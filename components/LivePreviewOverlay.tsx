import {
  Animated, AnimatedValue, batch, cleanup, colorScheme, computed, effect, keymap, List, reduceMotion,
  Scroll, setColorScheme, signal, Text, token, untracked, View, WebView,
  type CompositeAnimation, type PinchEvent, type Point, type Signal, type ViewRef, type WebViewRef, type WheelEvent,
} from "nsh";
import { Button, Input } from "nsh/base";
import {
  activeFrameId, activePageId, activePreviewRaceCandidate, canPreviewGoBack, canPromoteRaceCandidate,
  clearPreviewTransition, customHarnessBadge, framePreviewUrl, goBackInPreview, handleWebViewBridgeMessage, harnessIconId,
  isDeviceChromeEnabled, invalidateProjectCaches, localFrameHtml, modelsForHarness, pendingPreviewTransition, playRaceCandidate,
  previewFrameStates, projectBySlug, promoteRaceWinnerForProject, raceCandidatePreviewUrl, racesForProject, refreshRacesForProject,
  selectPreviewFrame, setCanvasTool, setPreviewFrameStates, setUiInputFocused, toggleDeviceChrome, type PreviewTransition,
} from "../store";
import { frameThumbnailUrl, latestFrameThumbnailUrl, snapshotRevisionForPreview } from "../store/index";
import { raceThumbnailUrl, type ViewportCamera } from "../store/snapshots";
import type { DesignFrame } from "../types";
import { formatShortcut, HarnessBadgeIcon, type IconName, UiButton, UiDivider, UiIcon, UiIconButton, UiPopover, SQUIRCLE } from "../ui";
import { chromeOffsets } from "../ui/device-catalog";
import {
  assertNever, createGestureDisplayLink, createGestureIdleWatcher, createThrottledPublisher,
  isValidPinchRatio, isZoomWheelModifier, nativePinchRatio, parseCameraWebViewMessage,
  resolveCursorFocalPoint, wheelZoomFactor,
} from "./camera-input";
import { CanvasFrameTiles } from "./CanvasFrameTiles";
import { DeviceChromeShell } from "./DeviceChromeShell";
import { trackFramePaint } from "./frame-paint";
import { formatCompactEffortLabel, formatCompactModelName } from "./model-label";
import { formatCandidateDisplay, isRaceBlinded } from "./race-format";
import { syncFrameWebViewConfig } from "./workspace-camera";

const STAGE_PAD = 28;
const TALL_PREVIEW_MIN_HEIGHT = 1600;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 16.0;
const ZOOM_STOPS = [0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 0.85, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0, 8.0, 16.0];
const ZOOM_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5];
const MAX_LIVE_FRAMES = 3;
const EAGER_SCREEN_PICKER_LIMIT = 24;
const EASE_STD: [number, number, number, number] = [0.32, 0.72, 0, 1];
const EASE_FADE: [number, number, number, number] = [0.25, 0.1, 0.25, 1];
const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";
const MENU_ROW = "h-7 flex-row items-center justify-between rounded-md px-2 hover:bg-field";

type EffTransition = PreviewTransition | "dismiss";
type ZoomMode = "fit" | "fit-width" | "custom";
type PreviewPopover = "none" | "screen" | "viewport" | "zoom";
type StageSize = { width: number; height: number };

export interface PreviewViewportPreset {
  id: string;
  label: string;
  width: number;
  height: number;
  device: DesignFrame["device"];
  profile: string;
}

export interface PreviewViewportOverride {
  id: string;
  width: number;
  height: number;
  device: DesignFrame["device"];
  profile: string;
}

export const PREVIEW_VIEWPORT_PRESETS: readonly PreviewViewportPreset[] = [
  { id: "mobile", label: "Mobile", width: 390, height: 844, device: "ios", profile: "iphone-15" },
  { id: "mobile-lg", label: "Mobile Large", width: 430, height: 932, device: "ios", profile: "iphone-18-pro-max" },
  { id: "tablet", label: "Tablet", width: 768, height: 1024, device: "ios", profile: "ipad-pro-11" },
  { id: "laptop", label: "Laptop", width: 1280, height: 800, device: "web", profile: "web" },
  { id: "desktop", label: "Desktop", width: 1440, height: 900, device: "web", profile: "web" },
  { id: "wide", label: "Wide", width: 1920, height: 1080, device: "web", profile: "web" },
];

const clampViewportDim = (raw: string, fallback: number): number => {
  const n = Math.round(Number.parseFloat(raw));
  return Number.isFinite(n) ? Math.max(240, Math.min(3840, n)) : fallback;
};

export function resolvePreviewStageFrame(
  frame: DesignFrame | null,
  override: PreviewViewportOverride | null,
): DesignFrame | null {
  if (!frame || !override) return frame;
  return {
    ...frame,
    width: override.width,
    height: override.height,
    device: override.device,
    profile: override.profile,
  };
}

function previewViewportIcon(width: number): IconName {
  if (width < 640) return "Smartphone";
  if (width < 1024) return "Tablet";
  return "Monitor";
}

function viewportDeviceForWidth(width: number, fallback: DesignFrame): Pick<DesignFrame, "device" | "profile"> {
  if (width < 640) return { device: "ios", profile: "iphone-15" };
  if (width < 1024) return { device: "ios", profile: "ipad-pro-11" };
  return fallback.device === "desktop" ? { device: "desktop", profile: "mac-window" } : { device: "web", profile: "web" };
}
type ActiveTransition = { fromId: string; toId: string; kind: EffTransition };
type AnimKey = "inX" | "inY" | "inScale" | "inOpacity" | "outX" | "outY" | "outScale" | "outOpacity" | "scrim";
type TransitionSpec = { duration: number; easing: [number, number, number, number]; tracks: ReadonlyArray<readonly [AnimKey, number, number]> };

const EMPTY_FRAME: DesignFrame = {
  id: "__empty__", page: "", title: "", file: "", device: "web", profile: "presentation-16-9",
  width: 0, height: 0, x: 0, y: 0, round: 1, references: [], adopted: [], status: "draft",
};
const ANIM_DEFAULTS: Record<AnimKey, number> = {
  inX: 0, inY: 0, inScale: 1, inOpacity: 1, outX: 0, outY: 0, outScale: 1, outOpacity: 1, scrim: 0,
};
const ANIM_KEYS: readonly AnimKey[] = [
  "inX", "inY", "inScale", "inOpacity", "outX", "outY", "outScale", "outOpacity", "scrim",
];
const TRANSITION_SPECS: Record<EffTransition, (w: number, h: number) => TransitionSpec> = {
  push: (w) => ({ duration: 360, easing: EASE_STD, tracks: [["inX", w, 0], ["outX", 0, -Math.round(w * 0.28)], ["scrim", 0, 0.26]] }),
  pop: (w) => ({ duration: 360, easing: EASE_STD, tracks: [["inX", -Math.round(w * 0.28), 0], ["outX", 0, w], ["scrim", 0.26, 0]] }),
  sheet: (_w, h) => ({ duration: 380, easing: EASE_STD, tracks: [["inY", h, 0], ["outScale", 1, 0.94], ["outY", 0, 8], ["scrim", 0, 0.34]] }),
  dismiss: (_w, h) => ({ duration: 340, easing: EASE_STD, tracks: [["inScale", 0.94, 1], ["inY", 8, 0], ["outY", 0, h], ["scrim", 0.34, 0]] }),
  zoom: () => ({ duration: 360, easing: EASE_STD, tracks: [["inScale", 0.93, 1], ["inOpacity", 0, 1], ["outScale", 1, 1.04], ["scrim", 0, 0.16]] }),
  fade: () => ({ duration: 220, easing: EASE_FADE, tracks: [["inOpacity", 0, 1]] }),
};

const clampAxis = (v: number, max: number) => (max <= 0 ? 0 : Math.max(-max, Math.min(max, v)));
const defaultZoomMode = (f: Pick<DesignFrame, "width" | "height"> | null): ZoomMode =>
  f && f.height > TALL_PREVIEW_MIN_HEIGHT && f.height > f.width * 1.4 ? "fit-width" : "fit";
const clampPreviewZoom = (scale: number, fit = MIN_ZOOM) =>
  Number.isFinite(scale) ? Math.max(Math.min(MIN_ZOOM, Math.max(0.02, fit * 0.5)), Math.min(MAX_ZOOM, scale)) : 1;

function outerGeometry(frame: DesignFrame, stage: StageSize, chromeOn: boolean) {
  const offsets = chromeOffsets(frame, chromeOn);
  const outerW = Math.max(1, frame.width + offsets.padLeft + offsets.padRight);
  const outerH = Math.max(1, frame.height + offsets.padTop + offsets.padBottom);
  const availW = Math.max(120, stage.width - STAGE_PAD * 2);
  const availH = Math.max(120, stage.height - STAGE_PAD * 2);
  return { offsets, outerW, outerH, fitScale: Math.min(1, availW / outerW, availH / outerH), fitWidthScale: Math.min(1, availW / outerW) };
}

function resolveScale(g: ReturnType<typeof outerGeometry>, mode: ZoomMode, custom: number): number {
  if (mode === "fit") return g.fitScale;
  return mode === "fit-width" ? g.fitWidthScale : clampPreviewZoom(custom, g.fitScale);
}

function computePanBounds(outerW: number, outerH: number, scale: number, stage: StageSize, mode: ZoomMode = "custom") {
  if (stage.width <= 0 || stage.height <= 0) return { maxX: 0, maxY: 0 };
  if (mode !== "custom") {
    return {
      maxX: Math.max(0, (outerW * scale - Math.max(120, stage.width - STAGE_PAD * 2)) / 2),
      maxY: Math.max(0, (outerH * scale - Math.max(120, stage.height - STAGE_PAD * 2)) / 2),
    };
  }
  const sw = outerW * scale, sh = outerH * scale;
  return {
    maxX: Math.max(0, (stage.width + sw) / 2 - Math.min(96, Math.max(32, sw * 0.35))),
    maxY: Math.max(0, (stage.height + sh) / 2 - Math.min(96, Math.max(32, sh * 0.35))),
  };
}

export function computePreviewZoomAtPoint(p: {
  outerW: number; outerH: number; stage: StageSize; fitScale: number;
  liveScale: number; liveTx: number; liveTy: number; nextScaleRaw: number; focalX?: number; focalY?: number;
}): { nextScale: number; panX: number; panY: number; tx: number; ty: number } {
  const nextScale = clampPreviewZoom(p.nextScaleRaw, p.fitScale);
  const fx = typeof p.focalX === "number" && Number.isFinite(p.focalX) ? p.focalX : p.stage.width / 2;
  const fy = typeof p.focalY === "number" && Number.isFinite(p.focalY) ? p.focalY : p.stage.height / 2;
  const rawX = fx - ((fx - p.liveTx) / p.liveScale) * nextScale - (p.stage.width - p.outerW * nextScale) / 2;
  const rawY = fy - ((fy - p.liveTy) / p.liveScale) * nextScale - (p.stage.height - p.outerH * nextScale) / 2;
  const b = computePanBounds(p.outerW, p.outerH, nextScale, p.stage, "custom");
  const panX = clampAxis(rawX, b.maxX), panY = clampAxis(rawY, b.maxY);
  return { nextScale, panX, panY, tx: (p.stage.width - p.outerW * nextScale) / 2 + panX, ty: (p.stage.height - p.outerH * nextScale) / 2 + panY };
}

function createPreviewTransitions() {
  const active = signal<ActiveTransition | null>(null);
  const anims: Record<AnimKey, AnimatedValue> = {
    inX: new AnimatedValue(0), inY: new AnimatedValue(0), inScale: new AnimatedValue(1), inOpacity: new AnimatedValue(1),
    outX: new AnimatedValue(0), outY: new AnimatedValue(0), outScale: new AnimatedValue(1), outOpacity: new AnimatedValue(1),
    scrim: new AnimatedValue(0),
  };
  const sheetIds = new Set<string>();
  let running: CompositeAnimation | null = null;
  let runId = 0;

  const reset = () => { for (const k of ANIM_KEYS) anims[k].set(ANIM_DEFAULTS[k]); };
  const stop = () => { runId += 1; running?.stop(); running = null; reset(); active.set(null); };
  cleanup(() => { running?.stop(); running = null; });

  const run = (fromId: string, toId: string, src: DesignFrame, dst: DesignFrame, req: PreviewTransition) => {
    const same = src.width === dst.width && src.height === dst.height && src.device === dst.device;
    let kind: EffTransition = same ? req : "fade";
    if (kind === "sheet") sheetIds.add(toId);
    else if (kind === "pop" && sheetIds.has(fromId)) { sheetIds.delete(fromId); kind = "dismiss"; }
    else if (kind !== "fade") sheetIds.delete(fromId);

    const myRun = ++runId;
    running?.stop(); running = null; reset();
    const spec = TRANSITION_SPECS[kind](Math.max(120, dst.width), Math.max(120, dst.height));
    const anim = Animated.parallel(
      spec.tracks.map(([k, from, to]) => { anims[k].set(from); return Animated.timing(anims[k], { toValue: to, duration: spec.duration, easing: spec.easing }); }),
      { stopTogether: true },
    );
    active.set({ fromId, toId, kind });
    running = anim;
    void anim.start(() => { if (myRun === runId) { running = null; reset(); active.set(null); } });
  };
  return { active, anims, run, stop, clearHistory: () => { sheetIds.clear(); stop(); } };
}

function layerShadow(t: ActiveTransition, isTop: boolean): string | undefined {
  if (!isTop) return undefined;
  if (t.kind === "push" || t.kind === "pop") return "-14px 0 34px rgba(0, 0, 0, 0.28)";
  return t.kind === "sheet" || t.kind === "dismiss" ? "0 -12px 36px rgba(0, 0, 0, 0.30)" : undefined;
}

function transitionMetrics(t: ActiveTransition | null, frameId: string, isActive: boolean, anims: Record<AnimKey, AnimatedValue>) {
  if (!t) return { isOutgoing: false, zIndex: isActive ? 2 : 1, transform: undefined, opacity: 1 as number | AnimatedValue, boxShadow: undefined, showScrim: false };
  const rev = t.kind === "pop" || t.kind === "dismiss";
  const topId = rev ? t.fromId : t.toId;
  const bottomId = rev ? t.toId : t.fromId;
  const isIn = t.toId === frameId;
  const isOut = t.fromId === frameId;
  let zIndex = 1;
  if (frameId === topId) zIndex = 3;
  else if (frameId === bottomId) zIndex = 2;
  let transform: Array<{ translateX: AnimatedValue } | { translateY: AnimatedValue } | { scale: AnimatedValue }> | undefined;
  let opacity: number | AnimatedValue = 1;
  if (isIn) { transform = [{ translateX: anims.inX }, { translateY: anims.inY }, { scale: anims.inScale }]; opacity = anims.inOpacity; }
  else if (isOut) { transform = [{ translateX: anims.outX }, { translateY: anims.outY }, { scale: anims.outScale }]; opacity = anims.outOpacity; }
  return { isOutgoing: isOut, zIndex, transform, opacity, boxShadow: layerShadow(t, frameId === topId), showScrim: t.kind !== "fade" && frameId === bottomId };
}

function createPreviewCamera(isVisible: () => boolean, activeFrame: () => DesignFrame | null, stageSize: () => StageSize) {
  const settled = signal<{ mode: ZoomMode; customZoom: number; scale: number; pos: { left: number; top: number } | null }>({ mode: "fit", customZoom: 1, scale: 1, pos: null });
  const hudPct = signal(100), pannable = signal(false), panTool = signal(false), spaceHeld = signal(false), dragging = signal(false);
  const stageDeltaX = new AnimatedValue(0), stageDeltaY = new AnimatedValue(0), stageScaleAnim = new AnimatedValue(1);

  let stageRef: ViewRef | null = null;
  let stageOrigin: Point = { x: 0, y: 44 };
  let lastPtr: Point | null = null;
  let dragAnchor: { x: number; y: number; panX: number; panY: number } | null = null;
  let settleAnim: CompositeAnimation | null = null;
  const stopSettle = () => { settleAnim?.stop(); settleAnim = null; };
  cleanup(stopSettle);
  const live = { mode: "fit" as ZoomMode, customZoom: 1, scale: 1, panX: 0, panY: 0, tx: -10000, ty: 0, settledTx: -10000, settledTy: 0 };

  const hud = createThrottledPublisher(80, 100, (pct) => hudPct.set(pct));
  const geomNow = () => { const f = activeFrame(); return f ? outerGeometry(f, stageSize(), isVisible() && isDeviceChromeEnabled()) : null; };

  const commitSettled = () => {
    stopSettle();
    idle.clear();
    if (!dragAnchor) link.stop();
    const g = untracked(geomNow), st = untracked(stageSize), ok = Boolean(g && st.width > 0);
    const b = g ? computePanBounds(g.outerW, g.outerH, live.scale, st, live.mode) : { maxX: 0, maxY: 0 };
    live.settledTx = ok ? Math.round(live.tx) : -10000;
    live.settledTy = ok ? Math.round(live.ty) : 0;
    stageDeltaX.set(ok ? live.tx - live.settledTx : 0);
    stageDeltaY.set(ok ? live.ty - live.settledTy : 0);
    stageScaleAnim.set(live.scale);
    batch(() => {
      const pos = ok ? { left: live.settledTx, top: live.settledTy } : null;
      settled.update((p) => (
        p.mode === live.mode && p.customZoom === live.customZoom && p.scale === live.scale &&
        p.pos?.left === pos?.left && p.pos?.top === pos?.top
          ? p : { mode: live.mode, customZoom: live.customZoom, scale: live.scale, pos }
      ));
      const canPan = b.maxX > 0 || b.maxY > 0;
      if (untracked(pannable) !== canPan) pannable.set(canPan);
      hud.flush(Math.max(1, Math.round(live.scale * 100)));
    });
  };

  const idle = createGestureIdleWatcher(140, () => dragAnchor !== null, commitSettled);
  const link = createGestureDisplayLink((now) => { idle.poll(now); return idle.active || dragAnchor !== null; });
  const touchGesture = () => { stopSettle(); idle.bump(); link.ensure(); };

  const apply = (mode: ZoomMode, custom: number, px: number, py: number, immediate = false) => {
    const g = untracked(geomNow), st = untracked(stageSize);
    if (!g || st.width <= 0 || st.height <= 0) { live.mode = mode; live.customZoom = custom; live.panX = px; live.panY = py; return; }
    const cc = clampPreviewZoom(custom, g.fitScale), sc = resolveScale(g, mode, cc);
    const b = computePanBounds(g.outerW, g.outerH, sc, st, mode);
    live.mode = mode; live.customZoom = cc; live.scale = sc;
    live.panX = clampAxis(px, b.maxX); live.panY = clampAxis(py, b.maxY);
    live.tx = (st.width - g.outerW * sc) / 2 + live.panX;
    live.ty = (st.height - g.outerH * sc) / 2 + live.panY;
    if (immediate) { commitSettled(); return; }
    stageDeltaX.set(live.tx - live.settledTx); stageDeltaY.set(live.ty - live.settledTy); stageScaleAnim.set(sc);
    const canPan = b.maxX > 0 || b.maxY > 0;
    if (untracked(pannable) !== canPan) pannable.set(canPan);
    hud.schedule(Math.max(1, Math.round(sc * 100)));
  };

  const computeInitial = (f: DesignFrame, st: StageSize, chromeOn: boolean) => {
    const mode = defaultZoomMode(f), g = outerGeometry(f, st, chromeOn), scale = resolveScale(g, mode, 1);
    const panY = mode === "fit-width" ? computePanBounds(g.outerW, g.outerH, scale, st, "fit-width").maxY : 0;
    return { mode, scale, panX: 0, panY, tx: Math.round((st.width - g.outerW * scale) / 2), ty: Math.round((st.height - g.outerH * scale) / 2 + panY) };
  };

  const anchorPan = (mode: ZoomMode, custom: number): Point => {
    const g = untracked(geomNow), st = untracked(stageSize);
    if (!g || st.width <= 0 || st.height <= 0 || mode === "fit") return { x: 0, y: 0 };
    const prevY = computePanBounds(g.outerW, g.outerH, live.scale, st, "fit-width").maxY;
    const nextY = computePanBounds(g.outerW, g.outerH, resolveScale(g, mode, custom), st, "fit-width").maxY;
    const atTop = prevY === 0 || Math.abs(live.panY - prevY) <= 1;
    return mode === "fit-width" || (atTop && nextY > 0) ? { x: 0, y: nextY } : { x: live.panX, y: live.panY };
  };

  const setFit = () => { panTool.set(false); apply("fit", live.customZoom, 0, 0, true); };
  const setFitSmooth = () => {
    setFit();
    if (reduceMotion()) return;
    const g = untracked(geomNow), st = untracked(stageSize);
    if (!g || st.width <= 0 || st.height <= 0) return;
    const targetScale = live.scale;
    const startScale = targetScale * 0.965;
    const dx0 = (g.outerW * (targetScale - startScale)) / 2;
    const dy0 = (g.outerH * (targetScale - startScale)) / 2;
    stageDeltaX.set(dx0);
    stageDeltaY.set(dy0);
    stageScaleAnim.set(startScale);
    const anim = Animated.parallel([
      Animated.timing(stageDeltaX, { toValue: 0, duration: 180, easing: EASE_STD }),
      Animated.timing(stageDeltaY, { toValue: 0, duration: 180, easing: EASE_STD }),
      Animated.timing(stageScaleAnim, { toValue: targetScale, duration: 180, easing: EASE_STD }),
    ], { stopTogether: true });
    settleAnim = anim;
    void anim.start(() => { if (settleAnim === anim) settleAnim = null; });
  };
  const setFitWidth = () => { const p = anchorPan("fit-width", live.customZoom); apply("fit-width", live.customZoom, p.x, p.y, true); };
  const setCustom = (n: number) => {
    const c = clampPreviewZoom(n, untracked(geomNow)?.fitScale ?? MIN_ZOOM), p = anchorPan("custom", c);
    apply("custom", c, p.x, p.y, true);
  };
  const stepZoom = (dir: 1 | -1) => setCustom(
    dir > 0 ? (ZOOM_STOPS.find((s) => s > live.scale + 0.015) ?? MAX_ZOOM) : ([...ZOOM_STOPS].reverse().find((s) => s < live.scale - 0.015) ?? MIN_ZOOM),
  );

  const zoomAt = (nextRaw: number, focal?: Point | null) => {
    const g = untracked(geomNow), st = untracked(stageSize);
    if (!g || st.width <= 0 || st.height <= 0) return;
    const next = computePreviewZoomAtPoint({
      outerW: g.outerW, outerH: g.outerH, stage: st, fitScale: g.fitScale,
      liveScale: live.scale, liveTx: live.tx, liveTy: live.ty, nextScaleRaw: nextRaw, focalX: focal?.x, focalY: focal?.y,
    });
    if (Math.abs(next.nextScale - live.scale) < 0.0001) return;
    touchGesture(); apply("custom", next.nextScale, next.panX, next.panY, false);
  };
  const panBy = (dx: number, dy: number) => {
    if (Number.isFinite(dx) && Number.isFinite(dy) && untracked(pannable)) { touchGesture(); apply(live.mode, live.customZoom, live.panX + dx, live.panY + dy, false); }
  };
  const startDrag = (pt: Point) => {
    if (!untracked(pannable)) return;
    dragAnchor = { x: pt.x, y: pt.y, panX: live.panX, panY: live.panY }; dragging.set(true); link.ensure();
  };
  const moveDrag = (pt: Point) => { if (dragAnchor) apply(live.mode, live.customZoom, dragAnchor.panX + (pt.x - dragAnchor.x), dragAnchor.panY + (pt.y - dragAnchor.y), false); };
  const endDrag = () => { if (dragAnchor || untracked(dragging)) { dragAnchor = null; dragging.set(false); commitSettled(); } };

  const focalFromPage = (pos?: Point) => {
    const pt = resolveCursorFocalPoint("live-preview-stage-canvas", () => (pos ? { x: pos.x - stageOrigin.x, y: pos.y - stageOrigin.y } : lastPtr));
    if (pt) lastPtr = pt;
    return pt;
  };
  const focalFromWebView = (cx: number, cy: number) => {
    const pt = resolveCursorFocalPoint("live-preview-stage-canvas", () => {
      const g = untracked(geomNow);
      return !g || (cx === 0 && cy === 0 && lastPtr) ? lastPtr : { x: live.tx + (cx + g.offsets.padLeft) * live.scale, y: live.ty + (cy + g.offsets.padTop) * live.scale };
    });
    if (pt) lastPtr = pt;
    return pt;
  };

  const onWheel = (e: WheelEvent) => {
    const lines = e.deltaMode === "lines";
    if (isZoomWheelModifier(e.modifiers)) {
      if (Number.isFinite(e.delta.y) && e.delta.y !== 0) zoomAt(live.scale * wheelZoomFactor(e.delta.y, lines), focalFromPage(e.pagePosition));
      return;
    }
    const m = lines ? 28 : 1;
    panBy(-e.delta.x * m, -e.delta.y * m);
  };
  const onPinch = (e: PinchEvent) => { const r = nativePinchRatio(Number(e.delta)); if (r !== 1) zoomAt(live.scale * r, focalFromPage(e.pagePosition)); };

  const handleWebViewCameraMessage = (raw: string): boolean => {
    const msg = parseCameraWebViewMessage(raw);
    if (!msg) return false;
    switch (msg.type) {
      case "design:space": spaceHeld.set(msg.held); if (!msg.held) endDrag(); return true;
      case "design:pinch": if (isValidPinchRatio(msg.ratio)) zoomAt(live.scale * msg.ratio, focalFromWebView(msg.clientX, msg.clientY)); return true;
      case "design:wheel": {
        const lines = msg.deltaMode === "lines";
        if (isZoomWheelModifier(msg)) { if (msg.deltaY !== 0) zoomAt(live.scale * wheelZoomFactor(msg.deltaY, lines), focalFromWebView(msg.clientX, msg.clientY)); return true; }
        if (!untracked(pannable)) return false;
        const m = lines ? 28 : 1; panBy(-msg.deltaX * m, -msg.deltaY * m); return true;
      }
      default: return assertNever(msg);
    }
  };

  return {
    settled, hudPct, pannable, panTool, spaceHeld, dragging, stageDeltaX, stageDeltaY, stageScaleAnim,
    setStageRef: (r: ViewRef | null) => { stageRef = r; },
    measureOrigin: () => {
      if (!untracked(isVisible)) return;
      void stageRef?.measure().then((m) => { if (untracked(isVisible) && m?.pagePosition && m.pagePosition.x > -10000) stageOrigin = m.pagePosition; }).catch(() => {});
    },
    computeInitial, apply, reapply: () => apply(live.mode, live.customZoom, live.panX, live.panY, true),
    setFit, setFitSmooth, setFitWidth, setCustom, stepZoom, handleWebViewCameraMessage,
    resetSession: (resetPan: boolean) => {
      stopSettle();
      live.mode = "fit"; live.customZoom = 1; live.panX = 0; live.panY = 0;
      stageDeltaX.set(0); stageDeltaY.set(0); settled.set({ mode: "fit", customZoom: 1, scale: live.scale, pos: null });
      if (resetPan) panTool.set(false);
    },
    resetOnExit: () => { stopSettle(); panTool.set(false); spaceHeld.set(false); dragging.set(false); dragAnchor = null; idle.clear(); link.stop(); },
    panHandlers: (trackHover: boolean) => ({
      onWheel, onPinch,
      onPressDown: (e: { pagePosition: Point }) => startDrag(e.pagePosition),
      onMouseMove: (e: { pagePosition: Point; pressedButton?: string | null }) => {
        if (trackHover) lastPtr = { x: e.pagePosition.x - stageOrigin.x, y: e.pagePosition.y - stageOrigin.y };
        if (dragging()) { if (e.pressedButton === null) endDrag(); else moveDrag(e.pagePosition); }
      },
      onTouchMove: (e: { pageX: number; pageY: number }) => { if (dragging()) moveDrag({ x: e.pageX, y: e.pageY }); },
      onPressUp: () => { if (dragging()) endDrag(); },
    }),
  };
}

type PreviewCamera = ReturnType<typeof createPreviewCamera>;
type PreviewTransitions = ReturnType<typeof createPreviewTransitions>;

const resolveCandidateLabel = (item?: { harness: string; label: string; model?: string | null }) => {
  if (!item) return "";
  const harnessName = item.label.split(" · ")[0]?.trim() || item.label;
  if (!item.model) return harnessName;
  return formatCompactModelName(item.model, {
    harnessLabel: harnessName,
    catalogModels: modelsForHarness(item.harness),
  });
};

function hashSummary(s?: string | null): string {
  let h = 0;
  if (s) for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function PreviewFrameLayer(props: {
  slug: string;
  frame: DesignFrame;
  viewportOverride: () => PreviewViewportOverride | null;
  frames: () => DesignFrame[];
  isRust: () => boolean;
  isVisible: () => boolean;
  isActive: () => boolean;
  popoverOpen: () => boolean;
  sampleWebViewAvailable: boolean;
  stageSize: () => StageSize;
  visitedFrameIds: () => string[];
  displayedFrame: Signal<string | null>;
  previewRefs: Map<string, WebViewRef>;
  transitions: PreviewTransitions;
  cam: PreviewCamera;
  previewTileCamera: () => ViewportCamera;
  candidate: () => { status: string; summary?: string | null; revision?: number } | undefined;
  webViewConfig: () => { allowScroll: boolean; pick: boolean; theme: string };
  reloadNonce: Signal<number>;
}) {
  const frameId = props.frame.id;
  cleanup(() => { props.previewRefs.delete(frameId); });
  const effW = () => props.viewportOverride()?.width ?? props.frame.width;
  const effH = () => props.viewportOverride()?.height ?? props.frame.height;
  const isResized = () => effW() !== props.frame.width || effH() !== props.frame.height;

  const liveUrl = computed<string | null>((prev) => {
    if (!props.isRust()) return null;
    const nonce = props.reloadNonce();
    const prevBase = prev ? prev.replace(/&reload=\d+$/, "") : prev;
    const rc = activePreviewRaceCandidate();
    const base = !rc
      ? framePreviewUrl(props.slug, props.frame.file, prevBase)
      : (() => {
          const c = props.candidate();
          return raceCandidatePreviewUrl(
            props.slug,
            rc.raceId,
            rc.candidateId,
            props.frame.file,
            prevBase,
            c ? `r${c.revision ?? 0}-${c.status}-${hashSummary(c.summary)}` : null,
          );
        })();
    if (!base || nonce <= 0) return base;
    return `${base}${base.includes("?") ? "&" : "?"}reload=${nonce}`;
  });
  const thumbUrl = () => {
    const rc = activePreviewRaceCandidate(), theme = colorScheme();
    if (rc) {
      const rev = props.candidate()?.revision ?? 0;
      const exact = raceThumbnailUrl(props.slug, rc.raceId, rc.candidateId, theme, props.frame.width, props.frame.height, "hi", rev);
      if (exact) return exact;
      const p = props.frames()[0];
      return p && (p.width !== props.frame.width || p.height !== props.frame.height)
        ? raceThumbnailUrl(props.slug, rc.raceId, rc.candidateId, theme, p.width, p.height, "hi", rev) : null;
    }
    const u = liveUrl(), rev = u ? snapshotRevisionForPreview(u) : null;
    return (rev ? frameThumbnailUrl(props.slug, props.frame, rev, theme) : null) ?? latestFrameThumbnailUrl(props.slug, props.frame, theme);
  };
  const hasSample = () => !props.isRust() && props.sampleWebViewAvailable;
  const sampleHtml = computed(() => (hasSample() ? localFrameHtml(props.slug, props.frame, colorScheme()) : undefined));
  const paint = trackFramePaint();
  const hasLoaded = () => paint.painted() !== null && paint.painted() === (liveUrl() ?? sampleHtml());
  const pendingThumb = () => (props.isActive() && !hasLoaded() && !isResized() ? thumbUrl() : null);

  effect(() => {
    if (props.isActive() && (hasLoaded() || Boolean(pendingThumb()) || (!liveUrl() && !hasSample()))) props.displayedFrame.set(frameId);
  });

  const layer = () => transitionMetrics(props.transitions.active(), frameId, props.isActive(), props.transitions.anims);
  const onStage = () => props.stageSize().width > 0 && ((props.displayedFrame() ?? (props.isActive() ? frameId : null)) === frameId || layer().isOutgoing);
  const shouldMount = () => props.isVisible() && (Boolean(liveUrl()) || hasSample()) && (props.isActive() || layer().isOutgoing || props.visitedFrameIds().includes(frameId));

  return (
    <View
      class="absolute top-0 bg-card"
      style={{
        left: onStage() ? 0 : -10000, width: effW(), height: effH(),
        backgroundColor: props.frame.background ?? undefined, zIndex: layer().zIndex,
        transform: layer().transform, opacity: layer().opacity, boxShadow: layer().boxShadow,
        pointerEvents: onStage() && props.isActive() && !props.popoverOpen() ? "auto" : "none",
      }}
    >
      <If
        when={shouldMount()}
        else={
          <If when={props.isVisible() && props.isActive() && !thumbUrl()}>
            <View class="flex-1 items-center justify-center p-6 gap-1">
              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>{props.frame.title}</Text>
              <Text class={`text-muted-foreground ${CAP}`}>{props.frame.file}</Text>
            </View>
          </If>
        }
      >
        <WebView
          testID={`live-preview-webview-${frameId}`}
          ref={(r) => { if (r) props.previewRefs.set(frameId, r); else props.previewRefs.delete(frameId); }}
          src={liveUrl() ?? undefined} html={sampleHtml()}
          allowNavigation={["127.0.0.1", "localhost"]} scrollable
          onLoad={(e) => {
            const ref = props.previewRefs.get(frameId);
            syncFrameWebViewConfig(ref, props.webViewConfig());
            ref?.injectJavaScript("window.__laneEmitPreviewStates && window.__laneEmitPreviewStates();");
            void paint.didLoad(ref, liveUrl(), e.url, sampleHtml());
          }}
          onError={() => paint.present(liveUrl() ?? sampleHtml() ?? null)}
          onMessage={(e: { data?: string }) => {
            if (typeof e?.data !== "string") return;
            if (props.isVisible() && props.isActive()) {
              if (!props.cam.handleWebViewCameraMessage(e.data)) handleWebViewBridgeMessage(props.slug, e.data, frameId, { kind: "preview" });
            } else if (e.data.includes("design:preview-states")) {
              handleWebViewBridgeMessage(props.slug, e.data, frameId, { kind: "preview-meta" });
            }
          }}
          class="flex-1 opacity-100"
        />
      </If>
      <CanvasFrameTiles
        slug={props.slug} testIDPrefix={`live-preview-cover-${frameId}`} baseUrl={pendingThumb} active={props.isVisible}
        frameX={() => 0} frameY={() => 0} width={effW} height={effH}
        camera={props.previewTileCamera} zIndex={10}
      />
      <If when={layer().showScrim}><View class="absolute inset-0 bg-bezel pointer-events-none" style={{ opacity: props.transitions.anims.scrim }} /></If>
    </View>
  );
}

function PreviewViewportMenu(props: {
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  baseFrame: () => DesignFrame | null;
  activeFrame: () => DesignFrame | null;
  override: () => PreviewViewportOverride | null;
  onSelect: (next: PreviewViewportOverride | null) => void;
  onOpenCustom: () => void;
}) {
  const curW = () => props.activeFrame()?.width ?? 0;
  const curH = () => props.activeFrame()?.height ?? 0;
  const baseW = () => props.baseFrame()?.width ?? curW();
  const baseH = () => props.baseFrame()?.height ?? curH();
  const isOverridden = () => props.override() !== null;
  const rotate = () => {
    const cur = props.activeFrame(), base = props.baseFrame();
    if (!cur || !base) return;
    const nextW = cur.height, nextH = cur.width;
    if (nextW === base.width && nextH === base.height) { props.onSelect(null); return; }
    props.onSelect({ id: "rotated", width: nextW, height: nextH, ...viewportDeviceForWidth(nextW, base) });
  };

  return (
    <UiPopover
      open={props.open()}
      onOpenChange={(e) => props.onOpenChange(e.open)}
      placement="bottom"
      align="center"
      offset={4}
      closeOnEscape
      closeOnPressOutside
      popupClass={`w-56 gap-0.5 border p-1 shadow-md rounded-lg ${SQUIRCLE}`}
      trigger={
        <Button
          testID="preview-viewport-menu"
          accessibilityLabel="Preview viewport dimensions"
          class={`h-7 shrink-0 flex-row items-center gap-1.5 rounded-md border px-2 hover:bg-card ${SQUIRCLE}`}
          classList={{
            "border-accent/50 bg-selection-row": isOverridden(),
            "border-hairline bg-field": !isOverridden(),
          }}
        >
          <UiIcon name={previewViewportIcon(curW())} size={12} tone={isOverridden() ? "foreground" : "icon-muted"} />
          <Text testID="preview-viewport-size" class={`text-foreground ${CAP} tabular-nums line-clamp-1`}>
            {`${curW()} × ${curH()}`}
          </Text>
          <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
        </Button>
      }
    >
      <View testID="preview-viewport-popover" class="gap-0.5">
        <Button
          testID="preview-viewport-original"
          accessibilityLabel="Reset to frame size"
          onPress={() => { props.onSelect(null); props.onOpenChange(false); }}
          class={MENU_ROW}
          classList={{ "bg-selection-row": !isOverridden() }}
        >
          <Text class={`text-foreground ${CTRL}`}>Frame size</Text>
          <View class="flex-row items-center gap-1.5">
            <Text class={`text-muted-foreground ${CAP} tabular-nums`}>{`${baseW()} × ${baseH()}`}</Text>
            <If when={!isOverridden()}><UiIcon name="Check" size={12} tone="icon" /></If>
          </View>
        </Button>
        <UiDivider />
        <Each of={PREVIEW_VIEWPORT_PRESETS} key={(p) => p.id}>
          {(preset) => {
            const sel = () => props.override()?.id === preset().id;
            return (
              <Button
                testID={`preview-viewport-preset-${preset().id}`}
                accessibilityLabel={`Preview at ${preset().label} (${preset().width} by ${preset().height})`}
                onPress={() => {
                  const p = preset();
                  props.onSelect({ id: p.id, width: p.width, height: p.height, device: p.device, profile: p.profile });
                  props.onOpenChange(false);
                }}
                class={MENU_ROW}
                classList={{ "bg-selection-row": sel() }}
              >
                <View class="flex-row items-center gap-1.5 min-w-0">
                  <UiIcon name={previewViewportIcon(preset().width)} size={12} tone="icon-muted" />
                  <Text class={`text-foreground ${CTRL} line-clamp-1`}>{preset().label}</Text>
                </View>
                <View class="flex-row items-center gap-1.5">
                  <Text class={`text-muted-foreground ${CAP} tabular-nums`}>{`${preset().width} × ${preset().height}`}</Text>
                  <If when={sel()}><UiIcon name="Check" size={12} tone="icon" /></If>
                </View>
              </Button>
            );
          }}
        </Each>
        <UiDivider />
        <Button
          testID="preview-viewport-rotate"
          accessibilityLabel="Rotate viewport orientation"
          onPress={() => { rotate(); props.onOpenChange(false); }}
          class={MENU_ROW}
        >
          <Text class={`text-foreground ${CTRL}`}>Rotate</Text>
          <Text class={`text-muted-foreground ${CAP} tabular-nums`}>{`${curH()} × ${curW()}`}</Text>
        </Button>
        <Button
          testID="preview-viewport-custom"
          accessibilityLabel="Custom viewport size"
          onPress={() => { props.onOpenChange(false); props.onOpenCustom(); }}
          class={MENU_ROW}
        >
          <Text class={`text-foreground ${CTRL}`}>Custom size…</Text>
        </Button>
      </View>
    </UiPopover>
  );
}

function PreviewCustomSizeBar(props: {
  baseFrame: () => DesignFrame | null;
  activeFrame: () => DesignFrame | null;
  onApply: (next: PreviewViewportOverride) => void;
  onClose: () => void;
}) {
  const initialW = props.activeFrame()?.width ?? 1280;
  const initialH = props.activeFrame()?.height ?? 800;
  const wDraft = signal(String(initialW));
  const hDraft = signal(String(initialH));
  let focused = false;
  const setFocused = (next: boolean) => { if (focused !== next) { focused = next; setUiInputFocused(next); } };
  cleanup(() => setFocused(false));

  const apply = () => {
    const base = props.baseFrame() ?? EMPTY_FRAME;
    const cur = props.activeFrame();
    const w = clampViewportDim(wDraft(), cur?.width ?? initialW);
    const h = clampViewportDim(hDraft(), cur?.height ?? initialH);
    setFocused(false);
    props.onApply({ id: "custom", width: w, height: h, ...viewportDeviceForWidth(w, base) });
    props.onClose();
  };

  return (
    <View testID="preview-custom-size-bar" class="h-10 absolute top-11 left-0 right-0 z-50 flex-row items-center justify-center gap-2 border-b border-hairline bg-sidebar/95 px-3 shadow-sm">
      <Text class={`text-muted-foreground ${CAP}`}>Viewport</Text>
      <Input
        testID="preview-custom-width-input"
        autoFocus
        accessibilityLabel="Preview width"
        value={wDraft()}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={({ value }) => wDraft.set(value)}
        onSubmit={apply}
        class={`h-6 w-20 rounded-md ${SQUIRCLE} border border-hairline bg-field px-2 text-foreground tabular-nums focus:border-ring ${CTRL}`}
      />
      <Text class={`text-muted-foreground ${CAP}`}>×</Text>
      <Input
        testID="preview-custom-height-input"
        accessibilityLabel="Preview height"
        value={hDraft()}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={({ value }) => hDraft.set(value)}
        onSubmit={apply}
        class={`h-6 w-20 rounded-md ${SQUIRCLE} border border-hairline bg-field px-2 text-foreground tabular-nums focus:border-ring ${CTRL}`}
      />
      <UiButton testID="preview-custom-apply-btn" label="Apply" size="sm" variant="primary" onPress={apply} />
      <UiIconButton icon="X" size={11} accessibilityLabel="Close custom size bar" tooltip="Close" onPress={() => { setFocused(false); props.onClose(); }} class="size-6" />
    </View>
  );
}

function PreviewZoomControls(props: {
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  cam: ReturnType<typeof createPreviewCamera>;
}) {
  return (
    <View testID="preview-zoom-controls" class={`flex-row items-center gap-0.5 rounded-md border border-hairline bg-field p-0.5 ${SQUIRCLE}`}>
      <UiIconButton testID="preview-zoom-out" icon="Minus" size={12} accessibilityLabel="Zoom out preview" tooltip={`Zoom out (${formatShortcut("mod+-")})`} onPress={() => props.cam.stepZoom(-1)} class="size-6" />
      <UiPopover
        open={props.open()} onOpenChange={(e) => props.onOpenChange(e.open)}
        placement="bottom" align="center" offset={4} closeOnEscape closeOnPressOutside
        popupClass={`w-40 gap-0.5 border p-1 shadow-md rounded-lg ${SQUIRCLE}`}
        trigger={
          <Button testID="preview-zoom-menu" accessibilityLabel="Preview zoom level" class="h-6 min-w-14 flex-row items-center justify-center gap-1 rounded-sm px-1.5 hover:bg-card">
            <Text testID="preview-zoom-pct" class={`text-foreground ${CAP} tabular-nums`}>{`${props.cam.hudPct()}%`}</Text>
            <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
          </Button>
        }
      >
        <View class="gap-0.5">
          <Button testID="preview-zoom-fit" accessibilityLabel="Fit preview to screen" onPress={() => { props.cam.setFit(); props.onOpenChange(false); }} class={MENU_ROW} classList={{ "bg-selection-row": props.cam.settled().mode === "fit" }}>
            <Text class={`text-foreground ${CTRL}`}>Fit to screen</Text>
            <Text class={`text-muted-foreground ${CAP}`}>{formatShortcut("mod+0")}</Text>
          </Button>
          <Button testID="preview-zoom-fit-width" accessibilityLabel="Fit preview to width" onPress={() => { props.cam.setFitWidth(); props.onOpenChange(false); }} class={MENU_ROW} classList={{ "bg-selection-row": props.cam.settled().mode === "fit-width" }}>
            <Text class={`text-foreground ${CTRL}`}>Fit width</Text>
            <If when={props.cam.settled().mode === "fit-width"}><UiIcon name="Check" size={12} tone="icon" /></If>
          </Button>
          <UiDivider />
          <Each of={ZOOM_PRESETS} key={(p) => String(p)}>
            {(preset) => {
              const pct = () => Math.round(preset() * 100);
              const sel = () => props.cam.settled().mode === "custom" && Math.abs(props.cam.settled().customZoom - preset()) < 0.01;
              return (
                <Button testID={`preview-zoom-preset-${pct()}`} accessibilityLabel={`Zoom preview to ${pct()}%`} onPress={() => { props.cam.setCustom(preset()); props.onOpenChange(false); }} class={MENU_ROW} classList={{ "bg-selection-row": sel() }}>
                  <Text class={`text-foreground ${CTRL} tabular-nums`}>{`${pct()}%`}</Text>
                  <If when={sel()}><UiIcon name="Check" size={12} tone="icon" /></If>
                </Button>
              );
            }}
          </Each>
        </View>
      </UiPopover>
      <UiIconButton testID="preview-zoom-in" icon="Plus" size={12} accessibilityLabel="Zoom in preview" tooltip={`Zoom in (${formatShortcut("mod++")})`} onPress={() => props.cam.stepZoom(1)} class="size-6" />
    </View>
  );
}

type PreviewRaceSession = ReturnType<typeof racesForProject>[number];
type PreviewRaceCandidate = PreviewRaceSession["candidates"][number];

function PreviewModelCandidateRows(props: {
  race: () => PreviewRaceSession | undefined;
  candidate: () => PreviewRaceCandidate | undefined;
  onSelect: () => void;
}) {
  return (
    <If when={(props.race()?.candidates.length ?? 0) > 0}>
      <View class="gap-0.5">
        <Text class={`px-2 pt-1 pb-0.5 text-muted-foreground ${CAP}`}>Model</Text>
        <Each of={props.race()?.candidates ?? []} key={(c) => c.candidateId}>
          {(cand, idx) => {
            const isBlinded = () => { const cur = props.race(); return Boolean(cur && isRaceBlinded(cur)); };
            const displayLabel = () => {
              const cur = props.race();
              return cur && isRaceBlinded(cur)
                ? formatCandidateDisplay(cur, cand(), idx()).primary
                : resolveCandidateLabel(cand());
            };
            const a11yLabel = () => {
              const cur = props.race();
              return cur && isRaceBlinded(cur)
                ? formatCandidateDisplay(cur, cand(), idx()).accessibilityLabel
                : cand().label;
            };
            return (
              <Button
                accessibilityLabel={`Switch preview to ${a11yLabel()}`}
                onPress={() => {
                  const cur = props.race();
                  if (cur) playRaceCandidate({ raceId: cur.raceId, candidateId: cand().candidateId, label: a11yLabel() });
                  props.onSelect();
                }}
                class="h-8 flex-row items-center gap-2 rounded-md px-2 hover:bg-field"
                classList={{ "bg-selection-row": cand().candidateId === props.candidate()?.candidateId }}
              >
                <If when={!isBlinded()}>
                  <HarnessBadgeIcon
                    harness={harnessIconId(cand().harness)}
                    badge={customHarnessBadge(cand().harness)}
                    size={13}
                  />
                </If>
                <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                  <Text class={`min-w-0 shrink text-foreground ${CTRL} line-clamp-1`}>{displayLabel()}</Text>
                  <If when={!isBlinded() && Boolean(formatCompactEffortLabel(cand().effort))}>
                    <Text class={`shrink-0 text-muted-foreground/65 ${CAP} line-clamp-1`}>
                      {formatCompactEffortLabel(cand().effort) ?? ""}
                    </Text>
                  </If>
                </View>
                <If when={cand().candidateId === props.candidate()?.candidateId}><UiIcon name="Check" size={12} tone="icon" /></If>
              </Button>
            );
          }}
        </Each>
      </View>
      <UiDivider />
    </If>
  );
}

function PreviewScreenOptionRow(props: {
  frame: () => DesignFrame;
  isSelected: () => boolean;
  onSelect: () => void;
}) {
  return (
    <Button
      accessibilityLabel={`Preview ${props.frame().title}`}
      onPress={() => { selectPreviewFrame(props.frame()); props.onSelect(); }}
      class="h-8 flex-row items-center gap-2 rounded-md px-2 hover:bg-field"
      classList={{ "bg-selection-row": props.isSelected() }}
    >
      <Text class={`flex-1 text-foreground ${CTRL} line-clamp-1`}>{props.frame().title}</Text>
      <If when={props.isSelected()}><UiIcon name="Check" size={12} tone="icon" /></If>
    </Button>
  );
}

function PreviewScreenPickerMenu(props: {
  frames: () => DesignFrame[];
  currentFrame: () => DesignFrame | null;
  race: () => PreviewRaceSession | undefined;
  candidate: () => PreviewRaceCandidate | undefined;
  onClose: () => void;
}) {
  const hasRaceModels = () => (props.race()?.candidates.length ?? 0) > 0;
  return (
    <If
      when={props.frames().length > EAGER_SCREEN_PICKER_LIMIT}
      else={
        <Scroll class="max-h-96" contentClass="gap-1">
          <PreviewModelCandidateRows race={props.race} candidate={props.candidate} onSelect={props.onClose} />
          <View class="gap-0.5">
            <If when={hasRaceModels()}><Text class={`px-2 pt-0.5 pb-0.5 text-muted-foreground ${CAP}`}>Screen</Text></If>
            <Each of={props.frames()} key={(f) => f.id}>
              {(f) => (
                <PreviewScreenOptionRow
                  frame={f}
                  isSelected={() => props.currentFrame()?.id === f().id}
                  onSelect={props.onClose}
                />
              )}
            </Each>
          </View>
        </Scroll>
      }
    >
      <View class="gap-1">
        <PreviewModelCandidateRows race={props.race} candidate={props.candidate} onSelect={props.onClose} />
        <If when={hasRaceModels()}><Text class={`px-2 pt-0.5 pb-0.5 text-muted-foreground ${CAP}`}>Screen</Text></If>
        <List
          class="h-80"
          each={props.frames()}
          keyExtractor={(f) => f.id}
          estimatedItemSize={34}
          contentClass="gap-0.5"
        >
          {(f) => (
            <PreviewScreenOptionRow
              frame={f}
              isSelected={() => props.currentFrame()?.id === f().id}
              onSelect={props.onClose}
            />
          )}
        </List>
      </View>
    </If>
  );
}

export function LivePreviewOverlay(props: { slug: string; visible?: boolean; sampleWebViewAvailable: boolean }) {
  const openPopover = signal<PreviewPopover>("none");
  const viewportOverride = signal<PreviewViewportOverride | null>(null);
  const customSizeOpen = signal(false);
  const promoting = signal(false);
  const reloadNonce = signal(0);
  const stageSize = signal<StageSize>({ width: 0, height: 0 });
  const visitedFrameIds = signal<string[]>([]);
  const displayedFrame = signal<string | null>(null);
  const previewRefs = new Map<string, WebViewRef>();
  const transitions = createPreviewTransitions();
  let wasVisible = false, skipNextReapply = false, lastDisplayedId: string | null = null, lastSlug = props.slug;

  const isVisible = () => props.visible !== false;
  const entry = () => projectBySlug(props.slug);
  const isRust = () => entry()?.source === "rust";
  const frames = computed<DesignFrame[]>((prev) => {
    const pid = activePageId();
    const all = entry()?.project.frames ?? [];
    const next = all.filter((f) => f.page === pid && !f.hidden);
    if (prev && prev.length === next.length && prev.every((f, i) => f === next[i])) return prev;
    return next;
  });
  const framesById = computed(() => new Map(frames().map((f) => [f.id, f])));
  const currentFrame = computed(() => {
    const id = activeFrameId();
    return (id ? framesById().get(id) : undefined) ?? frames()[0] ?? null;
  });
  const baseStageFrame = computed(() => {
    const id = displayedFrame();
    return (id ? framesById().get(id) : undefined) ?? currentFrame() ?? frames()[0] ?? null;
  });
  const mountedFrames = computed<DesignFrame[]>((prev) => {
    if (!isVisible()) return prev && prev.length === 0 ? prev : [];
    const byId = framesById();
    const ids = new Set<string>();
    const cur = currentFrame();
    if (cur) ids.add(cur.id);
    const disp = displayedFrame();
    if (disp) ids.add(disp);
    const tr = transitions.active();
    if (tr) {
      ids.add(tr.fromId);
      ids.add(tr.toId);
    }
    for (const id of visitedFrameIds()) ids.add(id);
    const next: DesignFrame[] = [];
    for (const id of ids) {
      const f = byId.get(id);
      if (f) next.push(f);
    }
    if (prev && prev.length === next.length && prev.every((f, i) => f === next[i])) return prev;
    return next;
  });
  const activeStageFrame = computed(() => resolvePreviewStageFrame(baseStageFrame(), viewportOverride()));
  const race = () => racesForProject(props.slug).find((r) => r.raceId === activePreviewRaceCandidate()?.raceId);
  const candidate = () => race()?.candidates.find((c) => c.candidateId === activePreviewRaceCandidate()?.candidateId);
  const isWinner = () => Boolean(candidate() && race()?.winnerCandidateId === candidate()?.candidateId);
  const canPromote = () => { const r = race(), c = candidate(); return Boolean(r && c && canPromoteRaceCandidate(r, c)); };
  const activeStates = () => { const cur = currentFrame(); return cur ? (previewFrameStates(props.slug, cur.id)?.states ?? []) : []; };
  const activeStateName = () => { const cur = currentFrame(); return cur ? (previewFrameStates(props.slug, cur.id)?.activeState ?? activeStates()[0] ?? "") : ""; };
  const cam = createPreviewCamera(isVisible, activeStageFrame, stageSize);

  const applyViewportOverride = (next: PreviewViewportOverride | null) => {
    const cur = currentFrame();
    if (cur) previewRefs.get(cur.id)?.injectJavaScript("window.__lanePrepareViewportResize && window.__lanePrepareViewportResize();");
    skipNextReapply = true;
    try {
      batch(() => {
        viewportOverride.set(next);
        customSizeOpen.set(false);
        cam.setFitSmooth();
      });
    } finally {
      skipNextReapply = false;
    }
  };

  const resetOverlay = (resetPan: boolean) => {
    wasVisible = false; skipNextReapply = false; lastDisplayedId = null;
    viewportOverride.set(null); customSizeOpen.set(false);
    transitions.clearHistory(); visitedFrameIds.set([]); displayedFrame.set(null); cam.resetSession(resetPan);
  };
  effect(() => { if (props.slug !== lastSlug) { lastSlug = props.slug; resetOverlay(true); } });
  effect(() => { if (!isVisible()) resetOverlay(false); });

  effect(() => {
    if (!isVisible()) return;
    const cur = currentFrame(), list = frames(), byId = framesById();
    const prev = untracked(visitedFrameIds), kept = prev.filter((id) => byId.has(id));
    const nextVisited = cur ? [cur.id, ...kept.filter((id) => id !== cur.id)].slice(0, MAX_LIVE_FRAMES) : kept.slice(0, MAX_LIVE_FRAMES);
    if (cur) previewRefs.get(cur.id)?.injectJavaScript("window.__laneEmitPreviewStates && window.__laneEmitPreviewStates();");
    if (nextVisited.length !== prev.length || nextVisited.some((id, i) => prev[i] !== id)) visitedFrameIds.set(nextVisited);

    const remaining = Math.min(2, Math.max(0, MAX_LIVE_FRAMES - nextVisited.length));
    if (activePreviewRaceCandidate() || Boolean(cur && cur.width * cur.height >= 2_500_000) || remaining <= 0 || list.length <= 1) return;
    const curIdx = cur ? list.findIndex((f) => f.id === cur.id) : 0;
    const pending = [1, -1, 2].map((o) => (curIdx >= 0 ? list[curIdx + o] : undefined))
      .filter((f): f is DesignFrame => Boolean(f && f.id !== cur?.id && !nextVisited.includes(f.id))).slice(0, remaining);
    if (pending.length === 0) return;
    const timer = setTimeout(() => {
      if (!untracked(isVisible)) return;
      visitedFrameIds.update((ex) => {
        const merged = ex.slice(0, MAX_LIVE_FRAMES);
        let changed = false;
        for (const item of pending) if (merged.length < MAX_LIVE_FRAMES && !merged.includes(item.id)) { merged.push(item.id); changed = true; }
        return changed ? merged : ex;
      });
    }, 90);
    return () => clearTimeout(timer);
  });

  effect(() => {
    const nextId = displayedFrame(), prevId = lastDisplayedId;
    if (!nextId || prevId === nextId) return;
    lastDisplayedId = nextId;
    const pending = untracked(pendingPreviewTransition), byId = untracked(framesById);
    const dst = byId.get(nextId), src = prevId ? byId.get(prevId) : undefined;
    const st = untracked(stageSize);
    if (pending?.toId === nextId) clearPreviewTransition();
    if (!untracked(isVisible) || !prevId || !src || !dst || st.width <= 0 || st.height <= 0 || reduceMotion()) { transitions.stop(); return; }
    transitions.run(prevId, nextId, src, dst, pending?.toId === nextId ? pending.transition : "fade");
  });

  const webViewConfig = () => ({ allowScroll: true, pick: false, theme: colorScheme(), pauseMotion: false });
  effect(() => { const cfg = webViewConfig(); for (const ref of previewRefs.values()) syncFrameWebViewConfig(ref, cfg); });

  effect(() => {
    const st = stageSize(), f = activeStageFrame(), chrome = isDeviceChromeEnabled();
    if (!isVisible() || !f || st.width <= 0 || st.height <= 0) return;
    cam.measureOrigin();
    if (!wasVisible) {
      wasVisible = true;
      const init = cam.computeInitial(f, st, chrome);
      cam.apply(init.mode, 1, init.panX, init.panY, true);
    } else if (skipNextReapply) {
      skipNextReapply = false;
    } else {
      cam.reapply();
    }
  });

  effect(() => {
    if (!isVisible()) return;
    try {
      const unbind = keymap.bind({
        "mod+plus": () => cam.stepZoom(1), "mod+shift+plus": () => cam.stepZoom(1),
        "mod+minus": () => cam.stepZoom(-1), "mod+0": () => cam.setFit(), "mod+1": () => cam.setCustom(1),
        "mod+shift+r": () => reloadPreview(),
        h: () => { if (cam.pannable()) cam.panTool.update((v) => !v); }, v: () => cam.panTool.set(false),
      }, { when: "notEditing" });
      return () => { unbind(); };
    } catch { return undefined; }
  });

  const previewTileCamera = computed<ViewportCamera>(() => {
    const st = stageSize(), s = cam.settled(), pos = s.pos ?? { left: -10000, top: 0 }, f = activeStageFrame();
    const off = f ? chromeOffsets(f, isVisible() && isDeviceChromeEnabled()) : { padLeft: 0, padTop: 0 };
    return { panX: pos.left + off.padLeft * s.scale, panY: pos.top + off.padTop * s.scale, zoom: s.scale, worldOriginX: 0, worldOriginY: 0, viewportW: st.width, viewportH: st.height };
  });

  const exitPreview = () => { openPopover.set("none"); cam.resetOnExit(); setCanvasTool("select"); };
  const applyState = (s: string) => {
    const cur = currentFrame();
    if (!cur) return;
    const info = previewFrameStates(props.slug, cur.id);
    if (info) setPreviewFrameStates(props.slug, cur.id, info.states, s);
    previewRefs.get(cur.id)?.injectJavaScript(`(window.__laneBridge?.setState ?? window.__laneSetState)?.(${JSON.stringify(s)});`);
  };
  const reloadPreview = () => {
    invalidateProjectCaches(props.slug);
    if (activePreviewRaceCandidate()) refreshRacesForProject(props.slug);
    reloadNonce.update((n) => n + 1);
    const cur = currentFrame();
    if (!cur) return;
    const ref = previewRefs.get(cur.id);
    if (!ref) return;
    if (!isRust()) {
      ref.reload();
      ref.injectJavaScript("(window.__laneBridge?.replayMotion ?? window.__laneReplayMotion)?.();");
    }
  };
  const stageCursor = () => {
    if (cam.dragging()) return "grabbing";
    return cam.pannable() && (cam.panTool() || cam.spaceHeld()) ? "grab" : "default";
  };
  const promoteLabel = () => {
    if (promoting()) return "Promoting…";
    return race()?.status === "promoted" ? "Switch" : "Promote";
  };
  const stageHandlers = cam.panHandlers(true), scrimHandlers = cam.panHandlers(false);

  return (
    <View
      testID={isVisible() ? "live-preview-stage" : "live-preview-stage-cached"}
      class="flex-col absolute top-0 bottom-0 left-0 w-full opacity-100"
      classList={{ "bg-background": isVisible() }}
      style={{ pointerEvents: isVisible() ? "auto" : "none" }}
    >
      <If when={isVisible()}>
        <View class="h-11 w-full shrink-0 flex-row items-center justify-between gap-3 border-b border-hairline bg-background px-3">
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0 overflow-hidden">
            <If when={canPreviewGoBack()}>
              <UiIconButton icon="ChevronLeft" accessibilityLabel="Back in flow" tooltip="Back" onPress={() => goBackInPreview(entry()?.project.frames ?? [], "pop")} />
            </If>
            <Text class={`shrink-0 text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Live preview</Text>
            <UiDivider vertical />
            <UiPopover
              open={openPopover() === "screen"} onOpenChange={(e) => openPopover.set(e.open ? "screen" : "none")}
              placement="bottom" align="start" offset={4} closeOnEscape closeOnPressOutside
              popupClass={`border p-1 shadow-md w-72 rounded-lg ${SQUIRCLE}`}
              trigger={
                <Button testID="live-preview-model" accessibilityLabel="Select preview screen" class={`h-7 min-w-0 shrink flex-row items-center gap-2 border border-border bg-card px-2.5 hover:bg-field max-w-90 rounded-md ${SQUIRCLE}`}>
                  <If when={(() => { const c = candidate(), r = race(); return c && !(r && isRaceBlinded(r)) ? c : null; })()}>
                    {(item) => (
                      <HarnessBadgeIcon
                        harness={harnessIconId(item().harness)}
                        badge={customHarnessBadge(item().harness)}
                        size={13}
                      />
                    )}
                  </If>
                  <Text class={`min-w-0 shrink text-foreground ${CTRL} line-clamp-1 font-[${token("weight-emphasis")}]`}>
                    {(() => {
                      const c = candidate(), r = race();
                      if (!c) return currentFrame()?.title ?? "Select screen";
                      const idx = Math.max(0, r?.candidates.findIndex((x) => x.candidateId === c.candidateId) ?? 0);
                      const label = r && isRaceBlinded(r) ? formatCandidateDisplay(r, c, idx).primary : resolveCandidateLabel(c);
                      return `${label} · ${currentFrame()?.title ?? "Select screen"}`;
                    })()}
                  </Text>
                  <UiIcon name="ChevronDown" size={13} tone="icon" />
                </Button>
              }
            >
              <If when={openPopover() === "screen"}>
                <PreviewScreenPickerMenu
                  frames={frames}
                  currentFrame={currentFrame}
                  race={race}
                  candidate={candidate}
                  onClose={() => openPopover.set("none")}
                />
              </If>
            </UiPopover>
            <If when={activeStates().length > 1}>
              <UiDivider vertical />
              <View testID="preview-state-pills" class={`shrink-0 flex-row items-center gap-0.5 rounded-md border border-hairline bg-field p-0.5 ${SQUIRCLE}`}>
                <Each of={activeStates()} key={(s) => s}>
                  {(s) => {
                    const sel = () => activeStateName() === s();
                    return (
                      <Button
                        testID={`preview-state-pill-${s()}`} accessibilityLabel={`Preview state ${s()}`} selected={sel()}
                        onPress={() => applyState(s())}
                        class={`h-6 px-2 items-center justify-center rounded-sm ${SQUIRCLE} transition-transform duration-150 active:scale-[0.97]`}
                        classList={{ "bg-card border border-hairline": sel(), "bg-transparent hover:bg-selection-row": !sel() }}
                      >
                        <Text class={`${CAP} line-clamp-1`} classList={{ "text-foreground": sel(), "text-muted-foreground": !sel() }}>{s()}</Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={Boolean(activeStageFrame())}>
              <PreviewViewportMenu
                open={() => openPopover() === "viewport"}
                onOpenChange={(open) => openPopover.set(open ? "viewport" : "none")}
                baseFrame={baseStageFrame}
                activeFrame={activeStageFrame}
                override={viewportOverride}
                onSelect={applyViewportOverride}
                onOpenCustom={() => customSizeOpen.set(true)}
              />
            </If>
            <PreviewZoomControls
              open={() => openPopover() === "zoom"}
              onOpenChange={(open) => openPopover.set(open ? "zoom" : "none")}
              cam={cam}
            />
            <UiIconButton testID="preview-pan-toggle" icon="Hand" accessibilityLabel="Pan zoomed preview" tooltip="Pan preview (H)" active={cam.panTool() || cam.spaceHeld()} disabled={!cam.pannable()} onPress={() => cam.panTool.update((v) => !v)} />
            <UiDivider vertical />
            <UiIconButton testID="preview-refresh" icon="RefreshCw" accessibilityLabel="Reload preview" tooltip={`Reload preview (${formatShortcut("mod+shift+r")})`} onPress={reloadPreview} />
            <UiIconButton icon="Smartphone" accessibilityLabel="Toggle device chrome" tooltip="Device chrome" active={isDeviceChromeEnabled()} onPress={toggleDeviceChrome} />
            <UiIconButton icon={colorScheme() === "dark" ? "Sun" : "Moon"} accessibilityLabel={colorScheme() === "dark" ? "Light" : "Dark"} tooltip={colorScheme() === "dark" ? "Switch to Light" : "Switch to Dark"} onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")} />
            <UiDivider vertical />
            <If when={activePreviewRaceCandidate()}>
              {(preview) => (
                <If
                  when={isWinner()}
                  else={
                    <UiButton
                      label={promoteLabel()} accessibilityLabel={race()?.status === "promoted" ? "Switch candidate" : "Promote"}
                      disabled={promoting() || !canPromote()} size="sm" variant="primary"
                      onPress={async () => {
                        const sel = preview();
                        promoting.set(true);
                        try {
                          const saved = await promoteRaceWinnerForProject(props.slug, sel.raceId, sel.candidateId);
                          if (saved && activePreviewRaceCandidate() === sel) exitPreview();
                        } finally { promoting.set(false); }
                      }}
                    />
                  }
                >
                  <View class="flex-row items-center gap-1 rounded-full border border-hairline bg-card px-2.5 py-0.5">
                    <UiIcon name="Check" size={12} tone="live" />
                    <Text class={`text-live ${CAP}`}>Active</Text>
                  </View>
                </If>
              )}
            </If>
            <UiButton label="Exit preview" icon="X" size="sm" variant="ghost" onPress={exitPreview} />
          </View>
        </View>
      </If>

      <View
        testID={isVisible() ? "live-preview-stage-canvas" : "live-preview-stage-canvas-cached"}
        ref={cam.setStageRef}
        class="min-h-0 absolute bottom-0 w-full bg-canvas overflow-hidden"
        style={{ top: 44, left: isVisible() ? 0 : -20000, cursor: stageCursor() }}
        {...stageHandlers}
        onLayout={(e) => {
          const { width, height } = e.bounds.size;
          if (width > 0 && height > 0 && (width !== stageSize().width || height !== stageSize().height)) {
            stageSize.set({ width, height }); cam.measureOrigin();
          }
        }}
      >
        <If when={isVisible()}>
          {() => {
            const chromeOn = () => isVisible() && isDeviceChromeEnabled();
            const shellGeom = () => { const f = activeStageFrame(); return f ? outerGeometry(f, stageSize(), chromeOn()) : null; };
            const shadow = () => colorScheme() === "dark"
              ? "0 28px 72px rgba(0, 0, 0, 0.52), 0 8px 24px rgba(0, 0, 0, 0.34), 0 1px 3px rgba(0, 0, 0, 0.24)"
              : "0 24px 64px rgba(0, 0, 0, 0.14), 0 8px 22px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.05)";
            const shellPos = () => {
              const sp = cam.settled().pos;
              if (sp !== null) return sp;
              const f = activeStageFrame(), st = stageSize();
              if (!f || st.width <= 0 || st.height <= 0) return { left: -10000, top: 0 };
              const init = cam.computeInitial(f, st, chromeOn());
              cam.stageScaleAnim.set(init.scale);
              return { left: init.tx, top: init.ty };
            };
            const showShell = () => stageSize().width > 0 && Boolean(activeStageFrame());
            return (
              <>
                <View
                  testID="live-preview-device-shell" class="absolute origin-top-left"
                  style={{
                    left: showShell() ? shellPos().left : -10000, top: showShell() ? shellPos().top : 0,
                    width: shellGeom()?.outerW ?? 0, height: shellGeom()?.outerH ?? 0,
                    transform: [{ translateX: cam.stageDeltaX }, { translateY: cam.stageDeltaY }, { scale: cam.stageScaleAnim }],
                  }}
                >
                  <DeviceChromeShell frame={activeStageFrame() ?? EMPTY_FRAME} chromeOn={chromeOn()} isSelected={false} boxShadow={shadow()} testIDPrefix="live-preview-">
                    <View testID="live-preview-viewport" class="overflow-hidden bg-card relative" style={{ width: activeStageFrame()?.width ?? 0, height: activeStageFrame()?.height ?? 0, backgroundColor: activeStageFrame()?.background ?? undefined }}>
                      <Each of={mountedFrames()} key={(f) => f.id}>
                        {(frame) => (
                          <PreviewFrameLayer
                            slug={props.slug} frame={frame()} viewportOverride={viewportOverride} frames={frames} isRust={isRust} isVisible={isVisible}
                            isActive={() => currentFrame()?.id === frame().id} popoverOpen={() => openPopover() !== "none" || customSizeOpen()} sampleWebViewAvailable={props.sampleWebViewAvailable}
                            stageSize={stageSize} visitedFrameIds={visitedFrameIds} displayedFrame={displayedFrame}
                            previewRefs={previewRefs} transitions={transitions} cam={cam}
                            previewTileCamera={previewTileCamera} candidate={candidate} webViewConfig={webViewConfig} reloadNonce={reloadNonce}
                          />
                        )}
                      </Each>
                    </View>
                  </DeviceChromeShell>
                </View>
                <If when={cam.pannable() && (cam.panTool() || cam.spaceHeld() || cam.dragging())}>
                  <View testID="live-preview-pan-scrim" class="absolute inset-0 z-40" style={{ cursor: cam.dragging() ? "grabbing" : "grab" }} {...scrimHandlers} />
                </If>
              </>
            );
          }}
        </If>
      </View>

      <If when={isVisible() && customSizeOpen() && Boolean(activeStageFrame())}>
        <PreviewCustomSizeBar
          baseFrame={baseStageFrame}
          activeFrame={activeStageFrame}
          onApply={applyViewportOverride}
          onClose={() => customSizeOpen.set(false)}
        />
      </If>
    </View>
  );
}
