import {
  AnimatedValue, batch, cleanup as onCleanup, computed, effect, reduceMotion, signal, untracked,
  type AnimatedNode, type PanEvent, type PinchEvent, type Point, type ViewProps, type ViewRef,
  type WebViewRef, type WheelEvent,
} from "nsh";
import { nativeSetCapturePaused } from "../bridge/core";
import {
  activeCommentId, isLeftSidebarOpen, leftSidebarWidth, MAX_ZOOM, MIN_ZOOM,
  pendingCommentPin, steppedZoom, syncZoomFromScroll,
} from "../store";
import { deferFrameSnapshotCaptures, isFrameInPaddedViewport, type ViewportCamera } from "../store/index";
import type { CanvasReference, DesignFrame } from "../types";
import {
  createGestureDisplayLink, createGestureIdleWatcher, createThrottledPublisher,
  isValidPinchRatio, isZoomWheelModifier, nativePinchRatio, parseCameraWebViewMessage,
  resolveCursorFocalPoint, wheelZoomFactor,
} from "./camera-input";

export { computeFrameGuides, snapFrameCoordinates, type FrameMeasureGuide, type FrameRect } from "../ui/device-catalog";

const WORLD_PAD = 120;
const STAGE_CROSS_THRESHOLDS = [0.86, 0.999] as const;
const GIANT_AREA = 2_500_000;
const MEDIUM_AREA = 1_200_000;
const MEDIUM_MIXED_TOTAL_AREA = 3_200_000;

export const GIANT_INTERACTIVE_ZOOM = 0.45;
export const PIXEL_CRISP_ON_ZOOM = 3.0;
export const PIXEL_CRISP_OFF_ZOOM = 2.6;
export const isGiantFrame = (frame: Pick<DesignFrame, "width" | "height">): boolean =>
  Math.max(0, frame.width) * Math.max(0, frame.height) >= GIANT_AREA;

export interface CanvasExtraBox { x: number; y: number; width: number; height: number; }
export interface LiveFrameSelectionOptions {
  previousLiveIds?: ReadonlySet<string>;
  hasCachedThumbnail?: (frame: Pick<DesignFrame, "id" | "x" | "y" | "width" | "height">) => boolean;
  allowOverviewDemote?: boolean;
}
export interface RaceCandidateViewportItem extends CanvasExtraBox { key: string; running: boolean; hasThumbnail?: boolean; }

type WorldOrigin = Point & { key: string };
type CanvasBounds = ReturnType<typeof computeCanvasBounds>;
type RectAcc = { minX: number; minY: number; maxX: number; maxY: number };
type GlideState = { targetPanX: number; targetPanY: number; targetZoom: number; lastTs: number };
type CameraDragMode =
  | { kind: "idle" }
  | { kind: "native-pan"; active: boolean }
  | { kind: "pointer-drag"; startX: number; startY: number; panX: number; panY: number }
  | { kind: "external" };

const clampZoom = (s: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, s));
const pivotPan = (pivot: number, pan: number, fromZ: number, toZ: number) => pivot - ((pivot - pan) / fromZ) * toZ;

export function syncFrameWebViewConfig(
  ref: WebViewRef | undefined,
  opt: { allowScroll: boolean; pick: boolean; theme: string; pauseMotion?: boolean },
): void {
  const motionJs = opt.pauseMotion !== undefined
    ? ` window.__laneSetMotionPaused && window.__laneSetMotionPaused(${opt.pauseMotion});`
    : "";
  ref?.injectJavaScript(
    `window.__laneAllowScroll = ${opt.allowScroll}; window.__laneSetPick && window.__laneSetPick(${opt.pick}); window.__laneSetTheme && window.__laneSetTheme(${JSON.stringify(opt.theme)});${motionJs}`,
  );
}

export function shouldUsePixelCrisp(zoom: number, previous = false): boolean {
  return Number.isFinite(zoom) && zoom >= (previous ? PIXEL_CRISP_OFF_ZOOM : PIXEL_CRISP_ON_ZOOM);
}

export function effectiveLiveFrameLimit(frames: ReadonlyArray<Pick<DesignFrame, "width" | "height">>, baseLimit = 4): number {
  const safeBase = Math.max(1, Math.floor(baseLimit));
  let maxArea = 0;
  let totalArea = 0;
  for (const f of frames) {
    const area = Math.max(0, f.width) * Math.max(0, f.height);
    maxArea = Math.max(maxArea, area);
    totalArea += area;
  }
  if (maxArea >= GIANT_AREA) return 1;
  if (maxArea >= MEDIUM_AREA) {
    // Allow small mixed desktop+mobile pages (e.g. 1 desktop + 1 web + 1 phone <= 3.2 MP total)
    // to keep all frames live so mobile frames aren't starved of layers or pick overlays.
    if (frames.length > 1 && frames.length <= safeBase && totalArea <= MEDIUM_MIXED_TOTAL_AREA) {
      return frames.length;
    }
    return Math.min(safeBase, 2);
  }
  return safeBase;
}

function rankByViewportDistance<T extends CanvasExtraBox>(items: ReadonlyArray<T>, cam: ViewportCamera, limit?: number): T[] {
  if (limit !== undefined && limit <= 0) return [];
  if (items.length <= 1) return [...items];
  const vpCx = cam.viewportW / 2;
  const vpCy = cam.viewportH / 2;
  const scored = items.map((item) => ({
    item,
    dist: Math.hypot(
      (item.x - cam.worldOriginX) * cam.zoom + cam.panX + (item.width * cam.zoom) / 2 - vpCx,
      (item.y - cam.worldOriginY) * cam.zoom + cam.panY + (item.height * cam.zoom) / 2 - vpCy,
    ),
  }));
  scored.sort((a, b) => a.dist - b.dist);
  return (limit !== undefined ? scored.slice(0, limit) : scored).map((e) => e.item);
}

function computeRaceSideBySideBudget(maxNonGiantArea: number, safeBase: number, currentSize: number): number {
  const cap = maxNonGiantArea >= MEDIUM_AREA ? Math.max(safeBase, 2) : Math.max(safeBase * 2, 4);
  return Math.max(cap, currentSize);
}

function computeRunningRaceCap(maxRunningArea: number, safeBase: number): number {
  if (maxRunningArea >= GIANT_AREA) return safeBase;
  if (maxRunningArea >= MEDIUM_AREA) return Math.max(safeBase, 4);
  return Math.max(safeBase * 3, 6);
}

export function selectLiveRaceCandidateKeys(
  candidates: ReadonlyArray<RaceCandidateViewportItem>,
  cam: ViewportCamera,
  focusedKey: string | null = null,
  baseLimit = 2,
): Set<string> {
  const live = new Set<string>();
  const safeBase = Math.max(1, Math.floor(baseLimit));
  const focusedRacePrefix = focusedKey ? `${focusedKey.split(":")[0]}:` : null;

  const runningVis: RaceCandidateViewportItem[] = [];
  const runningOff: RaceCandidateViewportItem[] = [];
  const siblingVis: RaceCandidateViewportItem[] = [];
  const uncachedVis: RaceCandidateViewportItem[] = [];
  const otherVis: RaceCandidateViewportItem[] = [];
  let maxRunningArea = 0;
  let maxNonGiantArea = 0;

  for (const c of candidates) {
    const area = Math.max(0, c.width) * Math.max(0, c.height);
    if (c.running) {
      maxRunningArea = Math.max(maxRunningArea, area);
      (isFrameInPaddedViewport(c, cam, 0.15) ? runningVis : runningOff).push(c);
      continue;
    }
    if (focusedKey && c.key === focusedKey) {
      live.add(c.key);
      continue;
    }
    if (area >= GIANT_AREA || !isFrameInPaddedViewport(c, cam, 0.25)) continue;
    maxNonGiantArea = Math.max(maxNonGiantArea, area);
    if (focusedRacePrefix && c.key.startsWith(focusedRacePrefix)) siblingVis.push(c);
    else if (c.hasThumbnail === false) uncachedVis.push(c);
    else otherVis.push(c);
  }

  const runningCap = computeRunningRaceCap(maxRunningArea, safeBase);
  let runningAdded = 0;
  for (const group of [runningVis, runningOff]) {
    for (const c of rankByViewportDistance(group, cam, runningCap - runningAdded)) {
      live.add(c.key);
      runningAdded += 1;
    }
  }

  // Mount visible non-giant race contenders simultaneously so side-by-side comparison never blanks siblings.
  const totalBudget = computeRaceSideBySideBudget(maxNonGiantArea, safeBase, live.size);
  for (const group of [siblingVis, uncachedVis, otherVis]) {
    const rem = totalBudget - live.size;
    if (rem <= 0) break;
    for (const c of rankByViewportDistance(group, cam, rem)) live.add(c.key);
  }
  return live;
}

function addValidIds(target: Set<string>, source: ReadonlySet<string>, valid: ReadonlySet<string>, cap = Infinity): void {
  for (const id of source) {
    if (target.size >= cap) break;
    if (valid.has(id)) target.add(id);
  }
}

export function selectLiveFrameIds(
  frames: ReadonlyArray<Pick<DesignFrame, "id" | "x" | "y" | "width" | "height">>,
  cam: ViewportCamera,
  selectedIds: ReadonlySet<string>,
  workingIds: ReadonlySet<string>,
  limit = 4,
  options?: LiveFrameSelectionOptions,
): Set<string> {
  const cap = Math.max(1, Math.floor(limit));
  const frameIds = new Set(frames.map((f) => f.id));
  if (options?.allowOverviewDemote && effectiveLiveFrameLimit(frames, cap) === 1) {
    const live = new Set<string>();
    addValidIds(live, workingIds, frameIds);
    if (cam.zoom >= GIANT_INTERACTIVE_ZOOM && selectedIds.size === 1) addValidIds(live, selectedIds, frameIds);
    return live;
  }
  if (frames.length <= cap) return frameIds;

  const live = new Set<string>();
  if (selectedIds.size === 1) addValidIds(live, selectedIds, frameIds);
  addValidIds(live, workingIds, frameIds, cap);

  const appendNearest = (pool: ReadonlyArray<typeof frames[number]>, max: number) => {
    for (const f of rankByViewportDistance(pool.filter((i) => !live.has(i.id)), cam, max - live.size)) live.add(f.id);
  };

  const visible = frames.filter((f) => isFrameInPaddedViewport(f, cam));
  if (cap > 1 && options?.previousLiveIds?.size) appendNearest(visible.filter((f) => options.previousLiveIds?.has(f.id)), cap);
  if (options?.hasCachedThumbnail) {
    const hasThumb = options.hasCachedThumbnail;
    appendNearest(visible.filter((f) => !hasThumb(f)), Math.min(frames.length, cap === 1 ? 2 : cap));
    if (live.size === 0) appendNearest(visible.length > 0 ? visible : frames, 1);
    return live;
  }
  appendNearest(visible, cap);
  appendNearest(frames, cap);
  return live;
}

const emptyAcc = (): RectAcc => ({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
function addBox(acc: RectAcc, x: number, y: number, w: number, h: number, topPad = 0): void {
  acc.minX = Math.min(acc.minX, x); acc.minY = Math.min(acc.minY, y - topPad);
  acc.maxX = Math.max(acc.maxX, x + w); acc.maxY = Math.max(acc.maxY, y + h);
}
const resolveBounds = (a: RectAcc) => ({
  minX: Number.isFinite(a.minX) ? a.minX : 0, minY: Number.isFinite(a.minY) ? a.minY : 0,
  maxX: Number.isFinite(a.maxX) ? a.maxX : 1200, maxY: Number.isFinite(a.maxY) ? a.maxY : 900,
});

export function computeCanvasBounds(
  frames: DesignFrame[],
  refs: CanvasReference[],
  pageComments: ReadonlyArray<{ x?: number | null; y?: number | null }>,
  extraFrames: ReadonlyArray<CanvasExtraBox> = [],
) {
  const frameAcc = emptyAcc();
  for (const f of frames) addBox(frameAcc, f.x, f.y, f.width, f.height);
  for (const b of extraFrames) addBox(frameAcc, b.x, b.y, b.width, b.height);
  const fr = resolveBounds(frameAcc);

  const totalAcc = frames.length > 0 || extraFrames.length > 0 ? { ...fr } : emptyAcc();
  for (const b of extraFrames) totalAcc.minY = Math.min(totalAcc.minY, b.y - 36);
  for (const r of refs) addBox(totalAcc, r.x, r.y, r.width, r.height, 28);
  for (const c of pageComments) {
    if (typeof c.x === "number") { totalAcc.minX = Math.min(totalAcc.minX, c.x); totalAcc.maxX = Math.max(totalAcc.maxX, c.x + 32); }
    if (typeof c.y === "number") { totalAcc.minY = Math.min(totalAcc.minY, c.y); totalAcc.maxY = Math.max(totalAcc.maxY, c.y + 32); }
  }
  return {
    ...resolveBounds(totalAcc),
    frameMinX: fr.minX, frameMinY: fr.minY, frameMaxX: fr.maxX, frameMaxY: fr.maxY,
    frameContentW: Math.max(400, fr.maxX - fr.minX), frameContentH: Math.max(400, fr.maxY - fr.minY),
  };
}

const initialOrigin = (key: string, b: CanvasBounds): WorldOrigin => ({ key, x: Math.round(b.minX - WORLD_PAD), y: Math.round(b.minY - WORLD_PAD) });
function expandOrigin(o: WorldOrigin, b: CanvasBounds): WorldOrigin {
  const x = b.minX - o.x < 16 ? Math.round(b.minX - WORLD_PAD) : o.x;
  const y = b.minY - o.y < 16 ? Math.round(b.minY - WORLD_PAD) : o.y;
  return x === o.x && y === o.y ? o : { key: o.key, x, y };
}

function createCameraChannel(
  initPanX: number, initPanY: number, initZoom: number,
  getOrigin: () => WorldOrigin, getSize: () => { width: number; height: number }, getReady?: () => boolean,
) {
  const tick = signal(0);
  let panX = initPanX, panY = initPanY, zoom = initZoom, lastPanAt = 0;

  const snapshot = computed<ViewportCamera>(() => {
    tick();
    const o = getOrigin(), vp = getSize(), ready = getReady ? getReady() : true;
    return { panX, panY, zoom, worldOriginX: o.x, worldOriginY: o.y, viewportW: ready ? vp.width : 0, viewportH: ready ? vp.height : 0 };
  });
  const commit = (px: number, py: number, z: number, now?: number): boolean => {
    if (panX === px && panY === py && zoom === z) return false;
    panX = px; panY = py; zoom = z;
    if (now !== undefined) lastPanAt = now;
    tick.update((n) => n + 1);
    return true;
  };
  return {
    get panX() { return panX; }, get panY() { return panY; }, get zoom() { return zoom; },
    snapshot, commit,
    maybePublishPan: (px: number, py: number, z: number, minZ: number, vpW: number, vpH: number, now: number) => {
      if (z >= minZ && now - lastPanAt >= 160 && (Math.abs(px - panX) > vpW * 0.45 || Math.abs(py - panY) > vpH * 0.45)) {
        commit(px, py, z, now);
      }
    },
    crossedUp: (nextZ: number, thresholds: readonly number[]) => thresholds.some((t) => zoom < t && nextZ >= t),
  };
}

function shouldPublishLiveZoom(prev: number, next: number): boolean {
  if (prev === next) return false;
  if ((prev < 0.12) !== (next < 0.12) || (prev < 0.999) !== (next < 0.999)) return true;
  if (next >= 0.999) return false;
  return Math.abs(next - prev) >= Math.max(0.01, prev * (next < prev ? 0.22 : 0.55));
}

export function createWorkspaceCamera(
  pageKey: () => string,
  pageBounds: () => CanvasBounds,
  isForeground: () => boolean,
  isMetalAccelerated?: () => boolean,
) {
  const isDragging = signal(false);
  const isNativePanning = signal(false);
  const isGestureActive = signal(false);
  const viewportSize = signal({ width: 900, height: 760 });
  const initialCameraReady = signal(false);

  let canvasViewportRef: ViewRef | null = null;
  let viewportPageOrigin = { x: isLeftSidebarOpen() ? leftSidebarWidth() : 0, y: 44 };
  let panX = 48, panY = 48, zoom = 0.45, lastFitKey = "";
  let dragMode: CameraDragMode = { kind: "idle" };
  let glide: GlideState | null = null;
  let animDirty = false, animFlushed = false, zoomFlushed = false;
  let animResetFrame: number | undefined, commentCameraFrame: number | undefined;
  let cameraFrameListener: ((px: number, py: number, z: number) => void) | null = null;

  const panXAnim = new AnimatedValue(panX), panYAnim = new AnimatedValue(panY);
  const zoomAnim = new AnimatedValue(zoom), invZoomAnim = new AnimatedValue(1 / zoom);
  const liveZoomSignal = signal(zoom), commentCameraTick = signal(0);
  const worldOrigin = signal(initialOrigin(pageKey(), pageBounds()));

  const settledChannel = createCameraChannel(panX, panY, zoom, worldOrigin, viewportSize, initialCameraReady);
  const tileChannel = createCameraChannel(panX, panY, zoom, worldOrigin, viewportSize);
  const stageChannel = createCameraChannel(panX, panY, zoom, worldOrigin, viewportSize);
  const zoomHud = createThrottledPublisher(64, Math.round(zoom * 100), () => { if (untracked(isForeground)) syncZoomFromScroll(zoom); });

  const hasNonWheelGesture = () =>
    (dragMode.kind === "native-pan" && dragMode.active) || dragMode.kind === "pointer-drag" || dragMode.kind === "external";
  const needsLink = () => dragMode.kind !== "idle" || wheelIdle.active || glide !== null;
  const syncGestureFlag = () => {
    const active = wheelIdle.active || hasNonWheelGesture();
    if (untracked(isGestureActive) !== active) {
      isGestureActive.set(active);
      nativeSetCapturePaused(active);
    }
  };

  const flushCameraAnims = () => {
    animDirty = false;
    panXAnim.set(panX); panYAnim.set(panY); zoomAnim.set(zoom); invZoomAnim.set(1 / zoom);
    cameraFrameListener?.(panX, panY, zoom);
    if (shouldPublishLiveZoom(untracked(liveZoomSignal), zoom)) liveZoomSignal.set(zoom);
  };

  const scheduleAnimFlush = (zoomChanged: boolean) => {
    if (animFlushed && (!zoomChanged || zoomFlushed)) { animDirty = true; return; }
    animFlushed = true; animDirty = false;
    panXAnim.set(panX); panYAnim.set(panY);
    if (zoomChanged) {
      zoomFlushed = true; zoomAnim.set(zoom); invZoomAnim.set(1 / zoom);
      if (shouldPublishLiveZoom(untracked(liveZoomSignal), zoom)) liveZoomSignal.set(zoom);
    }
    cameraFrameListener?.(panX, panY, zoom);
    if (animResetFrame === undefined) {
      animResetFrame = requestAnimationFrame(() => {
        animResetFrame = undefined; animFlushed = false; zoomFlushed = false;
        if (animDirty) flushCameraAnims();
      });
    }
  };

  const scheduleCommentTick = () => {
    if (commentCameraFrame !== undefined || !untracked(() => pendingCommentPin() || activeCommentId())) return;
    commentCameraFrame = requestAnimationFrame(() => {
      commentCameraFrame = undefined;
      if (pendingCommentPin() || activeCommentId()) commentCameraTick.update((n) => n + 1);
    });
  };

  const commitSettledCamera = () => {
    if (animResetFrame !== undefined) { cancelAnimationFrame(animResetFrame); animResetFrame = undefined; }
    animFlushed = false; zoomFlushed = false;
    if (animDirty) flushCameraAnims();
    batch(() => {
      if (untracked(liveZoomSignal) !== zoom) liveZoomSignal.set(zoom);
      zoomHud.flush(Math.max(1, Math.round(zoom * 100)));
      tileChannel.commit(panX, panY, zoom);
      stageChannel.commit(panX, panY, zoom);
      if (settledChannel.commit(panX, panY, zoom) && untracked(() => pendingCommentPin() || activeCommentId())) {
        commentCameraTick.update((n) => n + 1);
      }
    });
  };

  const wheelIdle = createGestureIdleWatcher(140, () => glide !== null, () => {
    if (!needsLink()) displayLink.stop();
    batch(() => { syncGestureFlag(); commitSettledCamera(); });
  });

  const displayLink = createGestureDisplayLink((now) => {
    if (glide) {
      const dt = Math.max(4, Math.min(32, glide.lastTs > 0 ? now - glide.lastTs : 8));
      glide.lastTs = now;
      const alpha = 1 - Math.exp(-dt / 28);
      const dx = glide.targetPanX - panX, dy = glide.targetPanY - panY, dz = glide.targetZoom - zoom;
      if (Math.abs(dx) < 0.25 && Math.abs(dy) < 0.25 && Math.abs(dz) < Math.max(0.0005, zoom * 0.0005)) {
        const t = glide; glide = null; applyCamera(t.targetPanX, t.targetPanY, t.targetZoom);
      } else {
        applyCamera(panX + dx * alpha, panY + dy * alpha, zoom + dz * alpha);
      }
    }
    wheelIdle.poll(now);
    return needsLink();
  });

  onCleanup(() => {
    nativeSetCapturePaused(false);
    if (animResetFrame !== undefined) cancelAnimationFrame(animResetFrame);
    if (commentCameraFrame !== undefined) cancelAnimationFrame(commentCameraFrame);
  });

  const applyCamera = (nextPanX: number, nextPanY: number, nextZoom: number, immediate = false) => {
    const clampedZoom = clampZoom(nextZoom);
    const zoomChanged = zoom !== clampedZoom;
    const crossedStageUp = zoomChanged && stageChannel.crossedUp(clampedZoom, STAGE_CROSS_THRESHOLDS);
    panX = nextPanX; panY = nextPanY; zoom = clampedZoom;
    if (!immediate) deferFrameSnapshotCaptures();
    if (immediate) { glide = null; flushCameraAnims(); commitSettledCamera(); return; }

    scheduleAnimFlush(zoomChanged);
    scheduleCommentTick();
    if (zoomChanged) zoomHud.schedule(Math.max(1, Math.round(zoom * 100)));
    if (crossedStageUp) stageChannel.commit(panX, panY, zoom, Date.now());

    const size = untracked(viewportSize);
    if (zoomChanged || size.width <= 0 || size.height <= 0) return;
    // When the native Metal compositor renders all frames directly on the GPU, never trigger
    // mid-pan DOM tile virtualization, VectorStage WKWebView syncs, or `commitSettledCamera()`
    // header re-mounts while panning; `commitSettledCamera()` updates them cleanly on settle.
    if (isMetalAccelerated && untracked(isMetalAccelerated)) return;
    const now = Date.now();
    stageChannel.maybePublishPan(panX, panY, zoom, 0.85, size.width, size.height, now);
    tileChannel.maybePublishPan(panX, panY, zoom, 0.28, size.width, size.height, now);
    const refZ = Math.min(zoom, settledChannel.zoom);
    const shiftX = Math.abs((size.width * 0.5 - panX) / zoom - (size.width * 0.5 - settledChannel.panX) / settledChannel.zoom) * refZ;
    const shiftY = Math.abs((size.height * 0.5 - panY) / zoom - (size.height * 0.5 - settledChannel.panY) / settledChannel.zoom) * refZ;
    if (shiftX > size.width * 3.5 || shiftY > size.height * 3.5) commitSettledCamera();
  };

  const zoomAtPoint = (nextScale: number, px: number, py: number, immediate = false) => {
    const clamped = clampZoom(nextScale);
    if (Math.abs(clamped - zoom) >= 0.0001) applyCamera(pivotPan(px, panX, zoom, clamped), pivotPan(py, panY, zoom, clamped), clamped, immediate);
  };

  const markWheelActive = () => { wheelIdle.bump(); syncGestureFlag(); displayLink.ensure(); };

  const syncWorldOrigin = (compensate: boolean) => {
    const key = pageKey(), bounds = pageBounds(), cur = worldOrigin();
    if (cur.key !== key) { const next = initialOrigin(key, bounds); worldOrigin.set(next); return next; }
    const next = expandOrigin(cur, bounds);
    if (next !== cur) {
      batch(() => {
        worldOrigin.set(next);
        if (compensate) applyCamera(panX + (next.x - cur.x) * zoom, panY + (next.y - cur.y) * zoom, zoom, true);
      });
    }
    return next;
  };
  effect(() => { syncWorldOrigin(true); });

  const worldSize = computed(() => {
    const o = worldOrigin(), b = pageBounds();
    return {
      width: Math.max(1200 + WORLD_PAD * 2, Math.max(400, b.maxX - o.x) + WORLD_PAD),
      height: Math.max(900 + WORLD_PAD * 2, Math.max(400, b.maxY - o.y) + WORLD_PAD),
    };
  });

  const focusRectOnCanvas = (rect: CanvasExtraBox, opts?: { minScale?: number; padX?: number; padY?: number; minContent?: number }) => {
    const vp = viewportSize();
    if (vp.width <= 40 || vp.height <= 40) return;
    const o = syncWorldOrigin(false);
    const scale = Math.max(
      opts?.minScale ?? 0.3,
      Math.min(0.85, (vp.width - (opts?.padX ?? 70) * 2) / Math.max(opts?.minContent ?? 200, rect.width), (vp.height - (opts?.padY ?? 70) * 2) / Math.max(opts?.minContent ?? 200, rect.height)),
    );
    applyCamera(Math.round(vp.width / 2 - (rect.x + rect.width / 2 - o.x) * scale), Math.round(vp.height / 2 - (rect.y + rect.height / 2 - o.y) * scale), scale, true);
  };

  const fitCanvasToFrames = () => {
    const b = pageBounds();
    focusRectOnCanvas({ x: b.frameMinX, y: b.frameMinY, width: b.frameMaxX - b.frameMinX, height: b.frameMaxY - b.frameMinY }, { minScale: MIN_ZOOM, padX: 72, padY: 64, minContent: 400 });
  };

  const revealRectOnCanvas = (rect: CanvasExtraBox, pad = 48) => {
    const vp = viewportSize();
    if (vp.width <= 40 || vp.height <= 40) return;
    const o = syncWorldOrigin(true);
    const sx0 = panX + (rect.x - o.x) * zoom;
    const sy0 = panY + (rect.y - o.y) * zoom;
    const sw = rect.width * zoom;
    const sh = rect.height * zoom;
    const axisDelta = (start: number, size: number, extent: number) => {
      if (size + pad * 2 >= extent) return start + size < pad || start > extent - pad ? extent / 2 - (start + size / 2) : 0;
      if (start < pad) return pad - start;
      return start + size > extent - pad ? extent - pad - (start + size) : 0;
    };
    const dx = axisDelta(sx0, sw, vp.width);
    const dy = axisDelta(sy0, sh, vp.height);
    if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) applyCamera(Math.round(panX + dx), Math.round(panY + dy), zoom, true);
  };

  const refreshViewportOrigin = () => {
    void canvasViewportRef?.measure().then((m) => { if (m?.pagePosition) viewportPageOrigin = m.pagePosition; }).catch(() => {});
  };
  const viewportPoint = (pt: Point): Point => ({ x: pt.x - viewportPageOrigin.x, y: pt.y - viewportPageOrigin.y });

  const applyWheel = (dx: number, dy: number, lines: boolean, magnify: boolean, pivot: Point) => {
    if (lines && !untracked(reduceMotion)) {
      const bpx = glide?.targetPanX ?? panX, bpy = glide?.targetPanY ?? panY, bz = glide?.targetZoom ?? zoom;
      if (magnify) {
        const nz = clampZoom(bz * wheelZoomFactor(dy, true));
        if (Math.abs(nz - bz) < 0.0001) return;
        glide = { targetPanX: pivotPan(pivot.x, bpx, bz, nz), targetPanY: pivotPan(pivot.y, bpy, bz, nz), targetZoom: nz, lastTs: glide?.lastTs ?? Date.now() };
      } else {
        glide = { targetPanX: bpx - dx * 28, targetPanY: bpy - dy * 28, targetZoom: bz, lastTs: glide?.lastTs ?? Date.now() };
      }
      displayLink.ensure();
      return;
    }
    glide = null;
    if (magnify) zoomAtPoint(zoom * wheelZoomFactor(dy, lines), pivot.x, pivot.y);
    else { const m = lines ? 28 : 1; applyCamera(panX - dx * m, panY - dy * m, zoom); }
  };

  const enterDragMode = (mode: CameraDragMode, draggingFlag: boolean, nativeFlag: boolean) => {
    glide = null; dragMode = mode; deferFrameSnapshotCaptures();
    batch(() => { if (draggingFlag) isDragging.set(true); if (nativeFlag) isNativePanning.set(true); syncGestureFlag(); });
    displayLink.ensure();
  };
  const finishDragSession = (clearWheel: boolean) => {
    dragMode = { kind: "idle" }; glide = null;
    if (clearWheel) wheelIdle.clear();
    if (!needsLink()) displayLink.stop();
    batch(() => { isDragging.set(false); isNativePanning.set(false); syncGestureFlag(); commitSettledCamera(); });
  };
  const startCameraDrag = (pt: Point) => enterDragMode({ kind: "pointer-drag", startX: pt.x, startY: pt.y, panX, panY }, true, true);
  const moveCameraDrag = (pt: Point) => { if (dragMode.kind === "pointer-drag") applyCamera(dragMode.panX + (pt.x - dragMode.startX), dragMode.panY + (pt.y - dragMode.startY), zoom); };
  const screenOffset = (anim: AnimatedValue, world: number, settled: number): AnimatedNode =>
    world === 0 ? anim.sub(settled) : zoomAnim.mul(world).add(anim).sub(settled);

  return {
    get zoom() { return zoom; }, get panX() { return panX; }, get panY() { return panY; },
    get viewportPageOrigin() { return viewportPageOrigin; },
    panBy: (dx: number, dy: number) => { if (Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0)) { glide = null; applyCamera(panX + dx, panY + dy, zoom); } },
    commitSettledCamera,
    setCameraFrameListener: (fn: ((px: number, py: number, z: number) => void) | null) => { cameraFrameListener = fn; },
    panXAnim, panYAnim, zoomAnim, invZoomAnim,
    screenOffsetX: (wx: number, sx: number) => screenOffset(panXAnim, wx, sx),
    screenOffsetY: (wy: number, sy: number) => screenOffset(panYAnim, wy, sy),
    isDragging, isNativePanning, isGestureActive, commentCameraTick,
    viewportCamera: settledChannel.snapshot, liveTileCamera: tileChannel.snapshot, vectorStageCamera: stageChannel.snapshot,
    liveZoom: liveZoomSignal, initialCameraReady, viewportSize, worldOrigin, worldSize, syncWorldOrigin,
    docToWorldX: (x: number) => x - worldOrigin().x, docToWorldY: (y: number) => y - worldOrigin().y,
    screenToDocX: (x: number) => (x - panX) / zoom + worldOrigin().x, screenToDocY: (y: number) => (y - panY) / zoom + worldOrigin().y,
    worldToScreenX: (x: number) => panX + x * zoom, worldToScreenY: (y: number) => panY + y * zoom,
    viewportPoint, fitCanvasToFrames, focusFrameOnCanvas: (f: DesignFrame) => focusRectOnCanvas(f), focusRectOnCanvas, revealRectOnCanvas,
    handleStepZoom: (delta: number) => { const vp = viewportSize(); zoomAtPoint(steppedZoom(zoom, delta), vp.width / 2, vp.height / 2, true); },
    handleSetZoom: (scale: number) => {
      const vp = viewportSize(), c = clampZoom(scale);
      if (vp.width > 40 && vp.height > 40) zoomAtPoint(c, vp.width / 2, vp.height / 2, true);
      else applyCamera(panX, panY, c, true);
    },
    setViewportRef: (ref: ViewRef | null) => { canvasViewportRef = ref; },
    focusViewport: () => canvasViewportRef?.focus(),
    setLastFitKey: (key: string) => { lastFitKey = key; },
    refreshViewportOrigin,
    onViewportLayout: (event: Parameters<NonNullable<ViewProps["onLayout"]>>[0]) => {
      const { width, height } = event.bounds.size;
      if (width <= 0 || height <= 0) return;
      refreshViewportOrigin();
      batch(() => {
        viewportSize.set({ width, height });
        const key = pageKey();
        if (lastFitKey !== key) { lastFitKey = key; fitCanvasToFrames(); }
        initialCameraReady.set(true);
      });
    },
    onViewportWheel: (e: Pick<WheelEvent, "delta" | "deltaMode" | "modifiers" | "pagePosition">) => { markWheelActive(); applyWheel(e.delta.x, e.delta.y, e.deltaMode === "lines", isZoomWheelModifier(e.modifiers), viewportPoint(e.pagePosition)); },
    onViewportPinch: (e: Pick<PinchEvent, "delta" | "pagePosition">) => {
      const ratio = nativePinchRatio(e.delta);
      if (ratio === 1) return;
      glide = null; markWheelActive();
      const pivot = viewportPoint(e.pagePosition);
      zoomAtPoint(zoom * ratio, pivot.x, pivot.y);
    },
    handleFrameInput: (data: string, getFrameOrigin: () => Point): boolean => {
      const msg = parseCameraWebViewMessage(data);
      if (!msg || msg.type === "design:space") return false;
      if (msg.type === "design:pinch" && !isValidPinchRatio(msg.ratio)) return true;
      markWheelActive();
      const o = getFrameOrigin();
      const pivot = resolveCursorFocalPoint("canvas-backdrop", () => ({ x: panX + (o.x + msg.clientX) * zoom, y: panY + (o.y + msg.clientY) * zoom })) ?? { x: 0, y: 0 };
      if (msg.type === "design:pinch") zoomAtPoint(zoom * msg.ratio, pivot.x, pivot.y);
      else applyWheel(msg.deltaX, msg.deltaY, msg.deltaMode === "lines", isZoomWheelModifier(msg), pivot);
      return true;
    },
    startCameraDrag, isCameraDragActive: () => dragMode.kind === "pointer-drag", moveCameraDrag,
    moveViewportCameraDrag: (pt: Point, handTool: boolean, midBtn: boolean) => {
      if (dragMode.kind === "pointer-drag" && (handTool || midBtn)) moveCameraDrag(pt);
      else if (dragMode.kind !== "pointer-drag" && midBtn) startCameraDrag(pt);
    },
    endCameraDrag: () => finishDragSession(true),
    endViewportCameraDrag: () => { if (dragMode.kind === "pointer-drag") finishDragSession(true); },
    beginNativePanPress: () => enterDragMode({ kind: "native-pan", active: false }, true, false),
    endNativePanPress: () => {
      if (dragMode.kind === "native-pan" && !dragMode.active) {
        dragMode = { kind: "idle" }; isDragging.set(false);
        if (!needsLink()) displayLink.stop();
      }
    },
    onNativePanStart: () => enterDragMode({ kind: "native-pan", active: true }, true, true),
    onNativePanEnd: (e: PanEvent) => {
      panX = typeof e.value?.x === "number" ? e.value.x : panX + e.translation.x;
      panY = typeof e.value?.y === "number" ? e.value.y : panY + e.translation.y;
      panXAnim.set(panX); panYAnim.set(panY); cameraFrameListener?.(panX, panY, zoom); deferFrameSnapshotCaptures();
      finishDragSession(false);
    },
    beginExternalGesture: () => enterDragMode({ kind: "external" }, false, false),
    endExternalGesture: () => {
      if (dragMode.kind !== "external") return;
      dragMode = { kind: "idle" };
      if (!needsLink()) displayLink.stop();
      syncGestureFlag();
    },
  };
}

export type WorkspaceCamera = ReturnType<typeof createWorkspaceCamera>;
