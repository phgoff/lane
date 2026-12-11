import { AnimatedValue, batch, cleanup as onCleanup, computed, signal, untracked, type Point, type WebViewRef } from "nsh";
import { nativeCommandKeyHeld, nativeMetalCanvasSetMarquee, nativeShiftKeyHeld } from "../bridge/core";
import {
  beginLayerSelection, canvasSelectionRevision, hasSelectedLayer, moveFramesByDelta,
  moveRaceOnCanvas, pickedElements, setActiveCommentId, setActiveFrameId,
  setLeftSidebarWidth, setRightInspectorWidth, setSelectedFrameIds, setUiInputFocused,
  toggleFrameInSelection, updateCanvasReference, updateFrame,
} from "../store";
import type { CanvasReference, DesignFrame, PickedElement } from "../types";
import { chromeOffsets } from "../ui/device-catalog";
import { isLinuxOs, isPrimaryModifier, type ModifierFlagsLike } from "../ui/platform";
import { assertNever } from "./camera-input";
import { computeFrameGuides, snapFrameCoordinates, type FrameMeasureGuide, type FrameRect, type WorkspaceCamera } from "./workspace-camera";

export const REFERENCE_CORNERS = ["nw", "ne", "sw", "se"] as const;
export type ReferenceCorner = (typeof REFERENCE_CORNERS)[number];
export type RectBox = { x: number; y: number; width: number; height: number };
export type RefResizePreview = RectBox & { id: string };

type DragCoords = { startX: number; startY: number; origX: number; origY: number; dx: number; dy: number; moved: boolean };

export type PointerInteraction =
  | { kind: "idle" }
  | (DragCoords & { kind: "frame-drag"; frameId: string; active: boolean; dragged: DesignFrame | null; others: DesignFrame[] })
  | { kind: "element-drag"; frameId: string; startX: number; startY: number; active: boolean; lastInjectMs: number }
  | { kind: "inline-text-select"; frameId: string; lastInjectMs: number }
  | { kind: "element-marquee"; frameId: string; startPageX: number; startPageY: number; startLocalX: number; startLocalY: number; frameX: number; frameY: number; padLeft: number; padTop: number; frameWidth: number; frameHeight: number; additive: boolean; baseSelectors: string[] | null; active: boolean; lastRunAt: number; lastLocalX: number; lastLocalY: number; lastPageX: number; lastPageY: number }
  | { kind: "canvas-marquee"; startPageX: number; startPageY: number; startWorldX: number; startWorldY: number; active: boolean; clickFrameId?: string; lastSelectAt?: number; pendingBox?: RectBox }
  | (DragCoords & { kind: "ref-drag"; refId: string; refIds: string[]; draggedBox: FrameRect; others: FrameRect[] })
  | { kind: "ref-resize"; refId: string; corner: ReferenceCorner; startX: number; startY: number; origX: number; origY: number; origW: number; origH: number; others: FrameRect[] }
  | (DragCoords & { kind: "race-drag"; raceId: string; active: boolean })
  | { kind: "sidebar-resize"; side: "left" | "right"; startX: number; startWidth: number };

export type InteractionVisual =
  | { kind: "idle" }
  | { kind: "frame-drag"; frameId: string }
  | { kind: "ref-drag"; refId: string }
  | { kind: "ref-resize"; preview: RefResizePreview }
  | { kind: "race-drag"; raceId: string }
  | { kind: "marquee" }
  | { kind: "sidebar-resize"; side: "left" | "right" };

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

type LastClick = { kind: "header" | "ref"; id: string; ts: number } | { kind: "pick"; id: string; x: number; y: number; ts: number };

export interface CanvasPointerDeps {
  slug: string;
  camera: WorkspaceCamera;
  webViewRefs: Readonly<Record<string, Pick<WebViewRef, "injectJavaScript"> | undefined>>;
  mirrorVectorStage: (frameId: string, script: string) => void;
  isTurnBusy: () => boolean;
  useMetalCanvas?: () => boolean;
  currentTool: () => string;
  isSpaceHeld: () => boolean;
  isChromeOn: () => boolean;
  activeFrameId: () => string | null;
  selectedFrameIds: () => string[];
  selectedFrameIdSet: () => ReadonlySet<string>;
  selectedRefIds: () => string[];
  selectedRefIdSet: () => ReadonlySet<string>;
  setSelectedRefIds: (ids: string[]) => void;
  toggleRefInSelection: (id: string) => void;
  framesById: () => Map<string, DesignFrame>;
  pageFrames: () => DesignFrame[];
  renderablePageFrames: () => DesignFrame[];
  visiblePageReferences: () => CanvasReference[];
  visibleRefById: () => Map<string, CanvasReference>;
  clearPickedElement: () => void;
  finishActiveInlineEdit: (commit?: boolean) => void;
  isDomInlineEditing: () => boolean;
  focusFrameWebView: (frameId: string) => void;
  pickCanvasElementAt: (frameId: string, x: number, y: number, edit?: boolean, additive?: boolean) => void;
  previewReferenceFullSize: (ref: CanvasReference) => void;
  startRenameFrame: (frame: DesignFrame) => void;
  isRenamingFrame: (frameId: string) => boolean;
  dismissTransientUi: () => void;
}

export function resolvePressModifiers(modifiers?: ModifierFlagsLike, os?: string) {
  return {
    cmd: modifiers !== undefined ? isPrimaryModifier(modifiers, os) : nativeCommandKeyHeld(),
    shift: modifiers !== undefined ? Boolean(modifiers.shift) : nativeShiftKeyHeld(),
  };
}

const sameStrings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const rectFromPoints = (x0: number, y0: number, x1: number, y1: number): RectBox => ({
  x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0),
});
const rectIntersects = (a: RectBox, b: RectBox) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const nowMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

function sameGuides(a: readonly FrameMeasureGuide[], b: readonly FrameMeasureGuide[]): boolean {
  return a.length === b.length && a.every((ga, i) => {
    const gb = b[i];
    return Boolean(gb && ga.id === gb.id && ga.kind === gb.kind && ga.axis === gb.axis && ga.x1 === gb.x1 && ga.y1 === gb.y1 && ga.length === gb.length && ga.label === gb.label);
  });
}

function edgeAutoPanVelocity(coord: number, extent: number): number {
  const m = 56;
  if (extent <= m * 2) return 0;
  const speed = (d: number) => (d <= m ? 420 * (d / m) ** 2 : 420 + 300 * Math.min(1, (d - m) / 140));
  if (coord < m) return speed(m - coord);
  return coord > extent - m ? -speed(coord - (extent - m)) : 0;
}

const STRUCTURAL_CONTAINER_TAGS = new Set([
  "SECTION", "MAIN", "HEADER", "FOOTER", "NAV", "ASIDE", "ARTICLE",
  "BODY", "HTML", "UL", "OL", "FORM", "TABLE", "THEAD", "TBODY",
]);

export function isPointInsidePickedRect(
  x: number,
  y: number,
  item: Pick<PickedElement, "rect"> | undefined,
  pad = 4,
): boolean {
  if (!item) return false;
  const r = item.rect;
  return x >= r.x - pad && x <= r.x + r.width + pad && y >= r.y - pad && y <= r.y + r.height + pad;
}

export function canDirectDragPickedElement(
  x: number,
  y: number,
  items: readonly PickedElement[],
  frame: Pick<DesignFrame, "width" | "height">,
): boolean {
  // Never hijack a multi-selection's union bounding box: dragging starts a fresh marquee cleanly.
  if (items.length !== 1) return false;
  const item = items[0];
  if (!item || !isPointInsidePickedRect(x, y, item, 4)) return false;
  const r = item.rect;
  const pos = (item.styles.position ?? "").trim().toLowerCase();
  if (pos === "absolute" || pos === "fixed") return true;
  if (STRUCTURAL_CONTAINER_TAGS.has(item.tagName.trim().toUpperCase())) return false;
  // Flow card/section containers marquee-select inside them instead of sliding the whole card.
  return r.width < Math.min(320, frame.width * 0.4) && r.height < 180;
}

const isAutoPanState = (s: PointerInteraction) =>
  (s.kind === "frame-drag" && s.active) || s.kind === "ref-drag" || s.kind === "ref-resize" ||
  (s.kind === "race-drag" && s.active) || (s.kind === "canvas-marquee" && s.active);

export function createCanvasPointer(deps: CanvasPointerDeps) {
  const { camera } = deps;
  const visual = signal<InteractionVisual>({ kind: "idle" });
  const marqueeRect = signal<RectBox | null>(null);
  const frameMeasureGuides = signal<FrameMeasureGuide[]>([]);
  const dragDxAnim = new AnimatedValue(0), dragDyAnim = new AnimatedValue(0);
  const dragScreenDx = dragDxAnim.mul(camera.zoomAnim), dragScreenDy = dragDyAnim.mul(camera.zoomAnim);

  let state: PointerInteraction = { kind: "idle" };
  let lastClick: LastClick | null = null;
  let lastInlineClick: { frameId: string; x: number; y: number; ts: number; count: number } | null = null;
  let lastDragEndTs = 0, handledAdditivePressTs = 0;
  let lastMoveX = Number.NaN, lastMoveY = Number.NaN;
  let lastHoverMs = 0, lastHoverX = -999, lastHoverY = -999, hasActiveHover = false;
  let guideRaf: number | undefined, lastGuideKey = "";
  let pendingGuide: { dragged: FrameRect; x: number; y: number; others: readonly FrameRect[] } | null = null;
  let marqueeRaf: number | undefined, pendingMarqueeRect: RectBox | null = null;
  let gpuMarqueeActive = false;
  let lastDragPagePos: Point | null = null;
  let pendingMarquee: { frameId: string; rect: RectBox; baseSelectors: string[] | null; revision: number } | null = null;
  let autoPanRaf: number | undefined, autoPanGen = 0, autoPanLastTs = 0, autoPanVx = 0, autoPanVy = 0, didAutoPan = false;

  const isAutoPanning = () => Math.abs(autoPanVx) > 6 || Math.abs(autoPanVy) > 6;
  const clearGpuMarquee = () => {
    if (!gpuMarqueeActive) return;
    gpuMarqueeActive = false;
    nativeMetalCanvasSetMarquee(false, 0, 0, 0, 0);
  };
  const clearMarqueeRect = () => {
    pendingMarqueeRect = null;
    if (marqueeRaf !== undefined) { cancelAnimationFrame(marqueeRaf); marqueeRaf = undefined; }
    if (untracked(marqueeRect) !== null) marqueeRect.set(null);
    clearGpuMarquee();
  };
  const setMarqueeVisual = (rect: RectBox) => {
    if (untracked(visual).kind !== "marquee") visual.set({ kind: "marquee" });
    pendingMarqueeRect = rect;
    if (untracked(marqueeRect) === null) {
      // Paint the very first marquee frame immediately so short/fast drags show with zero 1-frame delay.
      marqueeRect.set(rect);
      return;
    }
    if (marqueeRaf !== undefined) return;
    marqueeRaf = requestAnimationFrame(() => {
      marqueeRaf = undefined;
      const next = pendingMarqueeRect;
      pendingMarqueeRect = null;
      if (next && (state.kind === "canvas-marquee" || state.kind === "element-marquee")) {
        marqueeRect.set(next);
      }
    });
  };
  const stopAutoPan = () => {
    autoPanGen += 1;
    if (autoPanRaf !== undefined) { cancelAnimationFrame(autoPanRaf); autoPanRaf = undefined; }
    autoPanLastTs = 0; autoPanVx = 0; autoPanVy = 0; lastDragPagePos = null;
  };
  const clearMeasureGuides = () => {
    pendingGuide = null; lastGuideKey = "";
    if (guideRaf !== undefined) { cancelAnimationFrame(guideRaf); guideRaf = undefined; }
    if (untracked(frameMeasureGuides).length > 0) frameMeasureGuides.set([]);
  };
  onCleanup(() => { stopAutoPan(); clearMeasureGuides(); clearMarqueeRect(); });

  const scheduleGuides = (key: string, dragged: FrameRect, x: number, y: number, others: readonly FrameRect[]) => {
    if (key === lastGuideKey) return;
    lastGuideKey = key; pendingGuide = { dragged, x, y, others };
    if (guideRaf !== undefined) return;
    guideRaf = requestAnimationFrame(() => {
      guideRaf = undefined;
      const job = pendingGuide; pendingGuide = null;
      if (!job) return;
      const next = computeFrameGuides(job.dragged, job.x, job.y, job.others);
      if (!sameGuides(untracked(frameMeasureGuides), next)) frameMeasureGuides.set(next);
    });
  };

  const injectFrameJs = (frameId: string, script: string) => {
    deps.webViewRefs[frameId]?.injectJavaScript(script);
    deps.mirrorVectorStage(frameId, script);
  };
  const clearHover = (frameId?: string) => {
    const js = "window.__laneHoverAt && window.__laneHoverAt(-1, -1); window.__laneAltMeasureAt && window.__laneAltMeasureAt(-1, -1);";
    hasActiveHover = false;
    if (frameId) { injectFrameJs(frameId, js); return; }
    for (const ref of Object.values(deps.webViewRefs)) ref?.injectJavaScript(js);
    deps.mirrorVectorStage("", js);
  };
  const resetToIdle = (endExternal = false) => {
    const hadAutoPan = didAutoPan; didAutoPan = false;
    state = { kind: "idle" }; lastMoveX = Number.NaN; lastMoveY = Number.NaN;
    stopAutoPan(); clearMarqueeRect();
    if (untracked(visual).kind !== "idle") visual.set({ kind: "idle" });
    clearMeasureGuides();
    queueMicrotask(() => {
      if (state.kind === "idle") { dragDxAnim.set(0); dragDyAnim.set(0); }
    });
    if (hadAutoPan) camera.commitSettledCamera();
    if (endExternal) camera.endExternalGesture();
  };

  const isPointerInAutoPanEdge = (pos: Point | null): boolean => {
    if (!pos) return false;
    const vp = untracked(camera.viewportSize), pt = camera.viewportPoint(pos);
    return edgeAutoPanVelocity(pt.x, vp.width) !== 0 || edgeAutoPanVelocity(pt.y, vp.height) !== 0;
  };

  const ensureAutoPan = () => {
    if (autoPanRaf !== undefined) return;
    if (autoPanVx === 0 && autoPanVy === 0 && !isPointerInAutoPanEdge(lastDragPagePos)) return;
    const gen = ++autoPanGen; autoPanLastTs = nowMs();
    const step = () => {
      if (gen !== autoPanGen) return;
      autoPanRaf = undefined;
      if (!isAutoPanState(state) || !lastDragPagePos) { autoPanLastTs = 0; autoPanVx = 0; autoPanVy = 0; return; }
      const now = nowMs(), dt = Math.max(0.004, Math.min(0.032, (now - autoPanLastTs) / 1000)); autoPanLastTs = now;
      const vp = untracked(camera.viewportSize), pt = camera.viewportPoint(lastDragPagePos);
      const tvx = edgeAutoPanVelocity(pt.x, vp.width), tvy = edgeAutoPanVelocity(pt.y, vp.height);
      const k = 1 - Math.exp(-12 * dt);
      autoPanVx += (tvx - autoPanVx) * k; autoPanVy += (tvy - autoPanVy) * k;
      if (tvx === 0 && Math.abs(autoPanVx) < 1) autoPanVx = 0;
      if (tvy === 0 && Math.abs(autoPanVy) < 1) autoPanVy = 0;
      if (autoPanVx === 0 && autoPanVy === 0 && tvx === 0 && tvy === 0) {
        autoPanLastTs = 0;
        return;
      }
      if (autoPanVx !== 0 || autoPanVy !== 0) {
        const pdx = autoPanVx * dt, pdy = autoPanVy * dt; didAutoPan = true;
        batch(() => {
          camera.panBy(pdx, pdy);
          if (state.kind === "frame-drag" || state.kind === "ref-drag" || state.kind === "ref-resize" || state.kind === "race-drag") {
            state.startX += pdx; state.startY += pdy;
          }
          lastMoveX = Number.NaN; lastMoveY = Number.NaN;
          if (lastDragPagePos) onMove(lastDragPagePos, true);
        });
      }
      if (gen === autoPanGen && autoPanRaf === undefined) autoPanRaf = requestAnimationFrame(step);
    };
    autoPanRaf = requestAnimationFrame(step);
  };

  const startExternalDrag = (pos: Point, nextVisual: InteractionVisual) => {
    dragDxAnim.set(0); dragDyAnim.set(0); visual.set(nextVisual);
    lastDragPagePos = { x: pos.x, y: pos.y }; didAutoPan = false;
    camera.refreshViewportOrigin(); camera.beginExternalGesture(); ensureAutoPan();
  };

  const stepTranslate = (s: DragCoords, pt: Point, snap?: { box: FrameRect | null; others: readonly FrameRect[]; prefix: string }) => {
    const rawDx = (pt.x - s.startX) / camera.zoom, rawDy = (pt.y - s.startY) / camera.zoom;
    if (Math.abs(rawDx) > 1 || Math.abs(rawDy) > 1) s.moved = true;
    if (!snap) { s.dx = rawDx; s.dy = rawDy; dragDxAnim.set(rawDx); dragDyAnim.set(rawDy); return; }
    const cx = s.origX + rawDx, cy = s.origY + rawDy, autoPan = isAutoPanning();
    const snapped = snap.box && !autoPan ? snapFrameCoordinates(snap.box, cx, cy, snap.others) : { x: cx, y: cy };
    s.dx = snapped.x - s.origX; s.dy = snapped.y - s.origY;
    dragDxAnim.set(s.dx); dragDyAnim.set(s.dy);
    if (autoPan) clearMeasureGuides();
    else if (snap.box) scheduleGuides(`${snap.prefix}${Math.round(snapped.x)},${Math.round(snapped.y)}`, snap.box, snapped.x, snapped.y, snap.others);
  };

  const injectMarqueePick = (frameId: string, r: RectBox, baseSelectors: string[] | null, revision: number): boolean => {
    const ref = deps.webViewRefs[frameId];
    if (!ref) return false;
    ref.injectJavaScript(
      `window.__laneMarqueePick && window.__laneMarqueePick(${r.x.toFixed(1)}, ${r.y.toFixed(1)}, ${r.width.toFixed(1)}, ${r.height.toFixed(1)}, ${baseSelectors ? JSON.stringify(baseSelectors) : "null"}, ${revision});`,
    );
    return true;
  };

  const sendElementMarquee = (s: Extract<PointerInteraction, { kind: "element-marquee" }>, queueForLoad = false) => {
    const r = rectFromPoints(s.startLocalX, s.startLocalY, s.lastLocalX, s.lastLocalY);
    const rev = canvasSelectionRevision();
    injectMarqueePick(s.frameId, r, s.baseSelectors, rev);
    if (queueForLoad) pendingMarquee = { frameId: s.frameId, rect: r, baseSelectors: s.baseSelectors, revision: rev };
    return r;
  };

  const updateElementMarquee = (s: Extract<PointerInteraction, { kind: "element-marquee" }>, pt: Point) => {
    if (pt.x === s.lastPageX && pt.y === s.lastPageY) return;
    s.lastPageX = pt.x; s.lastPageY = pt.y;
    if (!s.active) {
      if (Math.hypot(pt.x - s.startPageX, pt.y - s.startPageY) <= 4) return;
      s.active = true; clearHover(s.frameId);
      if (!(s.additive && untracked(deps.activeFrameId) === s.frameId)) beginLayerSelection(s.frameId);
    }
    const z = Math.max(0.01, camera.zoom);
    s.lastLocalX = Math.max(0, Math.min(s.frameWidth, s.startLocalX + (pt.x - s.startPageX) / z));
    s.lastLocalY = Math.max(0, Math.min(s.frameHeight, s.startLocalY + (pt.y - s.startPageY) / z));
    const r = rectFromPoints(s.startLocalX, s.startLocalY, s.lastLocalX, s.lastLocalY);
    setMarqueeVisual({ x: s.frameX + s.padLeft + r.x, y: s.frameY + s.padTop + r.y, width: r.width, height: r.height });
    const now = Date.now();
    if (now - s.lastRunAt < 32) return;
    s.lastRunAt = now; sendElementMarquee(s);
  };

  const applyCanvasMarqueeSelection = (box: RectBox) => {
    const frames = deps.pageFrames();
    const chrome = deps.isChromeOn();
    const hits: string[] = [];
    for (let i = 0; i < frames.length; i += 1) {
      const f = frames[i];
      const off = chromeOffsets(f, chrome);
      const outer = (off.padLeft || off.padRight || off.padTop || off.padBottom)
        ? { x: f.x, y: f.y, width: f.width + off.padLeft + off.padRight, height: f.height + off.padTop + off.padBottom }
        : f;
      if (rectIntersects(outer, box)) hits.push(f.id);
    }
    const refs = deps.visiblePageReferences();
    const refHits: string[] = [];
    for (let i = 0; i < refs.length; i += 1) {
      const r = refs[i];
      if (rectIntersects(r, box)) refHits.push(r.id);
    }
    const fc = !sameStrings(untracked(deps.selectedFrameIds), hits), rc = !sameStrings(untracked(deps.selectedRefIds), refHits);
    if (fc || rc) batch(() => { if (fc) setSelectedFrameIds(hits); if (rc) deps.setSelectedRefIds(refHits); });
  };

  const updateCanvasMarquee = (s: Extract<PointerInteraction, { kind: "canvas-marquee" }>, pt: Point) => {
    if (!s.active) {
      if (Math.hypot(pt.x - s.startPageX, pt.y - s.startPageY) <= 4) return;
      s.active = true; ensureAutoPan();
    }
    const vp = camera.viewportPoint(pt);
    const box = rectFromPoints(s.startWorldX, s.startWorldY, camera.screenToDocX(vp.x), camera.screenToDocY(vp.y));
    // Use GPU-native Metal marquee on large overview canvases (0 live WebViews in front);
    // on normal canvases or zoomed-in vector stage, keep the DOM marquee cleanly above WebViews.
    const useGpuMarquee = Boolean(deps.useMetalCanvas?.()) && deps.pageFrames().length > 64 && camera.zoom < 0.86;
    if (useGpuMarquee) {
      if (untracked(visual).kind !== "marquee") visual.set({ kind: "marquee" });
      gpuMarqueeActive = true;
      s.pendingBox = box;
      nativeMetalCanvasSetMarquee(true, box.x, box.y, box.width, box.height);
      return;
    }
    if (gpuMarqueeActive) {
      gpuMarqueeActive = false;
      nativeMetalCanvasSetMarquee(false, 0, 0, 0, 0);
    }
    setMarqueeVisual(box);
    const now = nowMs();
    if (deps.pageFrames().length > 64 && s.lastSelectAt !== undefined && now - s.lastSelectAt < 100) {
      s.pendingBox = box;
      return;
    }
    s.lastSelectAt = now;
    s.pendingBox = undefined;
    applyCanvasMarqueeSelection(box);
  };

  const updateRefResize = (s: Extract<PointerInteraction, { kind: "ref-resize" }>, pt: Point) => {
    const dx = (pt.x - s.startX) / camera.zoom, dy = (pt.y - s.startY) / camera.zoom;
    const fromL = s.corner.endsWith("w"), fromT = s.corner.startsWith("n");
    const w = s.origW + (fromL ? -dx : dx), h = s.origH + (fromT ? -dy : dy);
    const scale = Math.max(Math.min(1, 64 / Math.max(s.origW, s.origH)), (w * s.origW + h * s.origH) / (s.origW * s.origW + s.origH * s.origH));
    const nw = Math.max(1, Math.round(s.origW * scale)), nh = Math.max(1, Math.round(s.origH * scale));
    const nx = s.origX + (fromL ? s.origW - nw : 0), ny = s.origY + (fromT ? s.origH - nh : 0);
    visual.set({ kind: "ref-resize", preview: { id: s.refId, x: nx, y: ny, width: nw, height: nh } });
    scheduleGuides(`ref-resize:${nx},${ny},${nw},${nh}`, { id: s.refId, x: nx, y: ny, width: nw, height: nh }, nx, ny, s.others);
  };

  const activateFrameDrag = (s: Extract<PointerInteraction, { kind: "frame-drag" }>, pt: Point) => {
    if (Math.hypot(pt.x - s.startX, pt.y - s.startY) <= 4) return false;
    const target = deps.framesById().get(s.frameId);
    if (!target || target.hidden || target.locked) { resetToIdle(); return false; }
    if (!deps.selectedFrameIdSet().has(s.frameId) || hasSelectedLayer(s.frameId)) setActiveFrameId(s.frameId);
    const frames = deps.renderablePageFrames(), selSet = deps.selectedFrameIdSet();
    const moving = deps.selectedFrameIds().length > 1 && selSet.has(s.frameId)
      ? new Set(frames.filter((f) => !f.locked && selSet.has(f.id)).map((f) => f.id))
      : new Set([s.frameId]);
    let others = frames.filter((f) => !moving.has(f.id));
    if (others.length > 64) {
      // Bound snap/guide neighbors to the 64 closest frames so dragging at overview zoom
      // on a 4,000-frame canvas stays locked at 120fps.
      const tcx = target.x + target.width * 0.5;
      const tcy = target.y + target.height * 0.5;
      others = others
        .map((f) => {
          const dx = f.x + f.width * 0.5 - tcx;
          const dy = f.y + f.height * 0.5 - tcy;
          return { f, d2: dx * dx + dy * dy };
        })
        .sort((a, b) => a.d2 - b.d2)
        .slice(0, 64)
        .map((e) => e.f);
    }
    s.active = true; s.moved = true; s.dragged = target; s.others = others;
    startExternalDrag({ x: s.startX, y: s.startY }, { kind: "frame-drag", frameId: s.frameId });
    return true;
  };

  const activateRaceDrag = (s: Extract<PointerInteraction, { kind: "race-drag" }>, pt: Point) => {
    if (Math.hypot(pt.x - s.startX, pt.y - s.startY) <= 4) return false;
    s.active = true; s.moved = true;
    startExternalDrag({ x: s.startX, y: s.startY }, { kind: "race-drag", raceId: s.raceId });
    return true;
  };

  const isPointerIdleOrLocal = (s: PointerInteraction) =>
    s.kind === "idle" || s.kind === "element-drag" || s.kind === "inline-text-select";
  const isBlockedByCanvasDrag = (k: PointerInteraction["kind"]) =>
    k === "canvas-marquee" || k === "ref-drag" || k === "ref-resize";

  const onMove = (pt: Point, fromAutoPan = false): boolean => {
    if (isPointerIdleOrLocal(state)) return false;
    if (state.kind === "sidebar-resize") {
      const dx = pt.x - state.startX;
      if (state.side === "left") setLeftSidebarWidth(state.startWidth + dx);
      else setRightInspectorWidth(state.startWidth - dx);
      return true;
    }
    if (state.kind === "element-marquee") { updateElementMarquee(state, pt); return true; }
    lastDragPagePos = { x: pt.x, y: pt.y };
    if (!fromAutoPan && isAutoPanState(state)) ensureAutoPan();
    if (pt.x === lastMoveX && pt.y === lastMoveY) return true;
    lastMoveX = pt.x; lastMoveY = pt.y;

    switch (state.kind) {
      case "frame-drag":
        if (state.active || activateFrameDrag(state, pt)) {
          stepTranslate(state, pt, { box: state.dragged, others: state.others, prefix: "" });
        }
        return true;
      case "race-drag":
        if (state.active || activateRaceDrag(state, pt)) stepTranslate(state, pt);
        return true;
      case "ref-drag": stepTranslate(state, pt, { box: state.draggedBox, others: state.others, prefix: "ref:" }); return true;
      case "canvas-marquee": updateCanvasMarquee(state, pt); return true;
      case "ref-resize": updateRefResize(state, pt); return true;
      default: return false;
    }
  };

  const commitFrameUp = (s: Extract<PointerInteraction, { kind: "frame-drag" }>, triggerClick: boolean) => {
    if (!s.active) {
      resetToIdle();
      if (!triggerClick) return;
      deps.clearPickedElement(); setActiveFrameId(s.frameId); setActiveCommentId(null);
      return;
    }
    lastDragEndTs = Date.now();
    batch(() => {
      if (!deps.isTurnBusy() && s.moved && (s.dx !== 0 || s.dy !== 0)) {
        const selIds = deps.selectedFrameIds();
        if (selIds.length > 1 && deps.selectedFrameIdSet().has(s.frameId)) moveFramesByDelta(deps.slug, selIds, s.dx, s.dy);
        else updateFrame(deps.slug, s.frameId, { x: Math.round(s.origX + s.dx), y: Math.round(s.origY + s.dy) }, true);
        camera.syncWorldOrigin(true);
      }
      resetToIdle(true);
    });
  };

  const commitRefUp = (s: Extract<PointerInteraction, { kind: "ref-drag" }>) => {
    batch(() => {
      if (!deps.isTurnBusy() && s.moved && (s.dx !== 0 || s.dy !== 0)) {
        lastDragEndTs = Date.now();
        const refsById = deps.visibleRefById();
        for (const id of s.refIds.length > 0 ? s.refIds : [s.refId]) {
          const t = refsById.get(id);
          if (!t || t.locked) continue;
          updateCanvasReference(deps.slug, id, {
            x: Math.round(id === s.refId ? s.origX + s.dx : t.x + Math.round(s.dx)),
            y: Math.round(id === s.refId ? s.origY + s.dy : t.y + Math.round(s.dy)),
          });
        }
        camera.syncWorldOrigin(true);
      } else if (!s.moved) {
        const now = Date.now();
        if (lastClick?.kind === "ref" && lastClick.id === s.refId && now - lastClick.ts < 360) {
          lastClick = null;
          const t = deps.visibleRefById().get(s.refId);
          if (t) deps.previewReferenceFullSize(t);
        } else {
          lastClick = { kind: "ref", id: s.refId, ts: now };
        }
      }
      resetToIdle(true);
    });
  };

  const commitMarqueeOrResizeUp = (
    s: Extract<PointerInteraction, { kind: "canvas-marquee" | "ref-resize" | "race-drag" }>,
    fromViewport: boolean,
  ) => {
    if (s.kind === "canvas-marquee") {
      if (s.active && s.pendingBox) {
        const finalBox = s.pendingBox;
        s.pendingBox = undefined;
        applyCanvasMarqueeSelection(finalBox);
      }
      if (s.active) lastDragEndTs = Date.now();
      resetToIdle();
      if (!s.active && s.clickFrameId) {
        setActiveFrameId(s.clickFrameId); setActiveCommentId(null);
        return;
      }
      if (!s.active && fromViewport && deps.currentTool() !== "hand" && deps.currentTool() !== "comment" && !deps.isSpaceHeld()) {
        deps.clearPickedElement(); setActiveFrameId(null); setActiveCommentId(null); setUiInputFocused(false);
      }
      return;
    }
    if (s.kind === "ref-resize") {
      const vis = untracked(visual), prev = vis.kind === "ref-resize" && vis.preview.id === s.refId ? vis.preview : null;
      batch(() => {
        resetToIdle(true);
        if (!deps.isTurnBusy() && prev) { updateCanvasReference(deps.slug, s.refId, { x: prev.x, y: prev.y, width: prev.width, height: prev.height }); camera.syncWorldOrigin(true); }
      });
      return;
    }
    if (!s.active) { resetToIdle(); return; }
    lastDragEndTs = Date.now();
    batch(() => {
      if (s.moved && (s.dx !== 0 || s.dy !== 0)) { moveRaceOnCanvas(deps.slug, s.raceId, Math.round(s.origX + s.dx), Math.round(s.origY + s.dy)); camera.syncWorldOrigin(true); }
      resetToIdle(true);
    });
  };

  const onUp = (opts?: { fromViewport?: boolean; triggerClick?: boolean }): boolean => {
    const s = state;
    if (s.kind === "idle") return false;
    const click = opts?.triggerClick ?? false;
    switch (s.kind) {
      case "frame-drag": commitFrameUp(s, click); return true;
      case "element-drag":
        resetToIdle();
        if (s.active) injectFrameJs(s.frameId, "window.__laneDragEnd && window.__laneDragEnd();");
        else if (click) deps.pickCanvasElementAt(s.frameId, s.startX, s.startY);
        return true;
      case "inline-text-select":
        resetToIdle();
        return true;
      case "element-marquee":
        resetToIdle();
        if (s.active) { lastDragEndTs = Date.now(); sendElementMarquee(s, true); }
        else if (click) {
          if (deps.webViewRefs[s.frameId]) deps.pickCanvasElementAt(s.frameId, s.startLocalX, s.startLocalY, false, s.additive);
          else setActiveFrameId(s.frameId);
        }
        return true;
      case "canvas-marquee":
      case "ref-resize":
      case "race-drag":
        commitMarqueeOrResizeUp(s, opts?.fromViewport ?? false);
        return true;
      case "ref-drag": commitRefUp(s); return true;
      case "sidebar-resize": resetToIdle(); return true;
      default: return assertNever(s);
    }
  };

  const cancelForBusyAgent = () => {
    lastClick = null; lastInlineClick = null;
    switch (state.kind) {
      case "idle": case "canvas-marquee": case "sidebar-resize": return;
      case "frame-drag": case "race-drag": resetToIdle(state.active); return;
      case "ref-drag": case "ref-resize": resetToIdle(true); return;
      case "element-drag": case "inline-text-select": case "element-marquee": resetToIdle(false); return;
      default: assertNever(state);
    }
  };

  const isDoublePick = (id: string, x: number, y: number, now: number) =>
    lastClick?.kind === "pick" && lastClick.id === id && now - lastClick.ts < 500 && Math.hypot(x - lastClick.x, y - lastClick.y) < 10;
  const handleInlineEditPressDown = (frame: DesignFrame, x: number, y: number, now: number) => {
    const activeEl = pickedElements()[0];
    if (activeEl && isPointInsidePickedRect(x, y, activeEl, 4)) {
      const sameSpot = lastInlineClick?.frameId === frame.id && now - lastInlineClick.ts < 380 && Math.hypot(x - lastInlineClick.x, y - lastInlineClick.y) < 8;
      const count = sameSpot && lastInlineClick ? Math.min(3, lastInlineClick.count + 1) : 1;
      lastInlineClick = { frameId: frame.id, x, y, ts: now, count };
      deps.focusFrameWebView(frame.id);
      deps.webViewRefs[frame.id]?.injectJavaScript(`window.__laneInlinePointerDown?.(${x.toFixed(1)}, ${y.toFixed(1)}, ${count});`);
      state = { kind: "inline-text-select", frameId: frame.id, lastInjectMs: 0 };
      return;
    }
    lastInlineClick = null; lastClick = null; resetToIdle(); clearHover(frame.id);
    camera.focusViewport();
    deps.clearPickedElement();
  };
  const toggleAdditiveFrame = (frameId: string) => {
    handledAdditivePressTs = Date.now();
    deps.clearPickedElement(); toggleFrameInSelection(frameId); setActiveCommentId(null);
  };
  const beginElementPickOrMarquee = (frame: DesignFrame, pt: Point, x: number, y: number, wasSame: boolean, shift: boolean) => {
    const prevPicked = wasSame ? pickedElements() : [];
    if (!frame.locked && !shift && canDirectDragPickedElement(x, y, prevPicked, frame)) {
      state = { kind: "element-drag", frameId: frame.id, startX: x, startY: y, active: false, lastInjectMs: 0 };
      return;
    }
    const off = chromeOffsets(frame, deps.isChromeOn()), additive = Boolean(shift && wasSame);
    state = {
      kind: "element-marquee", frameId: frame.id, startPageX: pt.x, startPageY: pt.y, startLocalX: x, startLocalY: y,
      frameX: frame.x, frameY: frame.y, padLeft: off.padLeft, padTop: off.padTop, frameWidth: frame.width, frameHeight: frame.height,
      additive, baseSelectors: additive ? prevPicked.map((p) => p.selector) : null, active: false, lastRunAt: 0, lastLocalX: x, lastLocalY: y, lastPageX: pt.x, lastPageY: pt.y,
    };
  };

  const stepElementDragMove = (
    s: Extract<PointerInteraction, { kind: "element-drag" }>,
    x: number,
    y: number,
    now: number,
  ) => {
    if (!s.active) {
      if (Math.hypot(x - s.startX, y - s.startY) > 4) {
        s.active = true;
        injectFrameJs(s.frameId, `window.__laneDragStartAt?.(${s.startX.toFixed(1)}, ${s.startY.toFixed(1)}); window.__laneDragMoveAt?.(${x.toFixed(1)}, ${y.toFixed(1)});`);
      }
      return;
    }
    if (now - s.lastInjectMs >= 16) {
      s.lastInjectMs = now;
      injectFrameJs(s.frameId, `window.__laneDragMoveAt?.(${x.toFixed(1)}, ${y.toFixed(1)});`);
    }
  };

  const buildRefSnapOthers = (exclude: ReadonlySet<string>): FrameRect[] => [
    ...deps.renderablePageFrames(),
    ...deps.visiblePageReferences().filter((r) => !exclude.has(r.id)).map((r) => ({ id: r.id, x: r.x, y: r.y, width: r.width, height: r.height })),
  ];
  const draggedFrameIdSet = computed<ReadonlySet<string>>(() => {
    const v = visual();
    if (v.kind !== "frame-drag") return EMPTY_STRING_SET;
    const selSet = deps.selectedFrameIdSet();
    if (deps.selectedFrameIds().length <= 1 || !selSet.has(v.frameId)) return new Set([v.frameId]);
    const set = new Set<string>([v.frameId]);
    for (const f of deps.pageFrames()) if (!f.locked && selSet.has(f.id)) set.add(f.id);
    return set;
  });

  return {
    visual, marqueeRect, frameMeasureGuides, dragDxAnim, dragDyAnim, dragScreenDx, dragScreenDy, draggedFrameIdSet,
    isActive: () => state.kind !== "idle",
    isCanvasDragActive: () => state.kind !== "idle" && state.kind !== "sidebar-resize" && state.kind !== "element-drag" && state.kind !== "inline-text-select",
    wasRecentDrag: (ms = 140) => Date.now() - lastDragEndTs < ms,
    wasRecentAdditivePress: (ms = 240) => Date.now() - handledAdditivePressTs < ms,
    onMove, onUp, cancelForBusyAgent,
    flushPendingMarquee: (frameId: string) => {
      if (!pendingMarquee || pendingMarquee.frameId !== frameId) return;
      const job = pendingMarquee;
      pendingMarquee = null;
      if (job.revision === canvasSelectionRevision()) injectMarqueePick(job.frameId, job.rect, job.baseSelectors, job.revision);
    },
    clearHoverIfActive: () => { if (hasActiveHover) clearHover(); },
    startSidebarResize: (side: "left" | "right", startX: number, startWidth: number) => {
      state = { kind: "sidebar-resize", side, startX, startWidth }; visual.set({ kind: "sidebar-resize", side });
    },
    endSidebarResizeOnly: () => { if (state.kind === "sidebar-resize") resetToIdle(); },
    startBackdropMarquee: (pt: Point) => {
      if (deps.currentTool() === "hand" || deps.currentTool() === "comment" || deps.isSpaceHeld()) return;
      camera.refreshViewportOrigin();
      const vp = camera.viewportPoint(pt);
      state = { kind: "canvas-marquee", startPageX: pt.x, startPageY: pt.y, startWorldX: camera.screenToDocX(vp.x), startWorldY: camera.screenToDocY(vp.y), active: false };
    },
    startRacePressDown: (raceId: string, pt: Point, origX: number, origY: number) => {
      if (deps.currentTool() === "hand" || deps.isSpaceHeld()) return;
      camera.focusViewport();
      state = { kind: "race-drag", raceId, startX: pt.x, startY: pt.y, origX, origY, dx: 0, dy: 0, active: false, moved: false };
    },
    startFrameHeaderPressDown: (frame: DesignFrame, pt: Point, mods?: ModifierFlagsLike) => {
      deps.dismissTransientUi();
      const m = resolvePressModifiers(mods);
      if (m.cmd || m.shift) { toggleAdditiveFrame(frame.id); return; }
      deps.clearPickedElement();
      if (!(deps.selectedFrameIds().length > 1 && deps.selectedFrameIdSet().has(frame.id))) setActiveFrameId(frame.id);
      setActiveCommentId(null);
      if (deps.isTurnBusy() || deps.isRenamingFrame(frame.id)) return;
      const now = Date.now();
      if (lastClick?.kind === "header" && lastClick.id === frame.id && now - lastClick.ts < 340) {
        lastClick = null; resetToIdle(); deps.startRenameFrame(frame); return;
      }
      lastClick = { kind: "header", id: frame.id, ts: now };
      if (!frame.locked && deps.currentTool() !== "hand" && !deps.isSpaceHeld()) {
        state = { kind: "frame-drag", frameId: frame.id, startX: pt.x, startY: pt.y, origX: frame.x, origY: frame.y, dx: 0, dy: 0, active: false, moved: false, dragged: null, others: [] };
      }
    },
    startFrameSurfacePressDown: (frame: DesignFrame, pt: Point, pos: Point, mods?: ModifierFlagsLike) => {
      camera.focusViewport(); deps.dismissTransientUi();
      const m = resolvePressModifiers(mods);
      if (m.cmd || m.shift) { toggleAdditiveFrame(frame.id); return; }
      if (deps.isTurnBusy() || deps.currentTool() !== "select" || deps.isSpaceHeld()) return;
      // Never drag a frame from its interior surface (use frame-header for moving frames):
      // close-up drags marquee-select elements inside the frame; overview drags marquee-select frames.
      const minElementZoom = frame.width * frame.height >= 2_500_000 ? 0.45 : 0.4;
      if (camera.zoom >= minElementZoom && Boolean(deps.webViewRefs[frame.id])) {
        const x = Math.max(0, Math.min(frame.width, pos.x)), y = Math.max(0, Math.min(frame.height, pos.y));
        const off = chromeOffsets(frame, deps.isChromeOn());
        state = {
          kind: "element-marquee", frameId: frame.id, startPageX: pt.x, startPageY: pt.y, startLocalX: x, startLocalY: y,
          frameX: frame.x, frameY: frame.y, padLeft: off.padLeft, padTop: off.padTop, frameWidth: frame.width, frameHeight: frame.height,
          additive: false, baseSelectors: null, active: false, lastRunAt: 0, lastLocalX: x, lastLocalY: y, lastPageX: pt.x, lastPageY: pt.y,
        };
        return;
      }
      camera.refreshViewportOrigin();
      const vp = camera.viewportPoint(pt);
      state = {
        kind: "canvas-marquee", startPageX: pt.x, startPageY: pt.y,
        startWorldX: camera.screenToDocX(vp.x), startWorldY: camera.screenToDocY(vp.y), active: false, clickFrameId: frame.id,
      };
    },
    startFramePickPressDown: (frame: DesignFrame, pt: Point, pos: Point, mods?: ModifierFlagsLike) => {
      deps.dismissTransientUi();
      const wasSame = deps.activeFrameId() === frame.id;
      const x = Math.max(0, Math.min(frame.width, pos.x)), y = Math.max(0, Math.min(frame.height, pos.y));
      const now = Date.now(), { cmd, shift } = resolvePressModifiers(mods);
      if (wasSame && deps.isDomInlineEditing() && !cmd && !shift) { handleInlineEditPressDown(frame, x, y, now); return; }
      if (!shift && !cmd && !deps.isTurnBusy() && isDoublePick(frame.id, x, y, now)) { lastClick = null; lastInlineClick = null; resetToIdle(); deps.pickCanvasElementAt(frame.id, x, y, true); return; }
      camera.focusViewport();
      if (cmd || (shift && !wasSame && deps.selectedFrameIds().length >= 1)) { toggleAdditiveFrame(frame.id); return; }
      if (deps.isTurnBusy()) { deps.clearPickedElement(); setActiveFrameId(frame.id); return; }
      deps.finishActiveInlineEdit(true);
      lastClick = shift ? null : { kind: "pick", id: frame.id, x, y, ts: now };
      beginElementPickOrMarquee(frame, pt, x, y, wasSame, shift);
    },
    onFramePickMove: (frame: DesignFrame, pt: Point, pos: Point, altHeld: boolean) => {
      if (deps.isTurnBusy() || camera.isDragging() || camera.isGestureActive() || isBlockedByCanvasDrag(state.kind)) return;
      if (state.kind === "element-marquee") { updateElementMarquee(state, pt); return; }
      if (state.kind === "frame-drag") { onMove(pt); return; }
      const x = Math.max(0, Math.min(frame.width, pos.x)), y = Math.max(0, Math.min(frame.height, pos.y)), now = Date.now();
      if (state.kind === "inline-text-select" && state.frameId === frame.id) {
        if (now - state.lastInjectMs >= 16) { state.lastInjectMs = now; deps.webViewRefs[frame.id]?.injectJavaScript(`window.__laneInlinePointerMove?.(${x.toFixed(1)}, ${y.toFixed(1)});`); }
        return;
      }
      if (deps.isDomInlineEditing()) return;
      if (state.kind === "element-drag" && state.frameId === frame.id) { stepElementDragMove(state, x, y, now); return; }
      const hoverIntervalMs = isLinuxOs() ? 50 : 32;
      if (now - lastHoverMs < hoverIntervalMs || (Math.abs(x - lastHoverX) < 2 && Math.abs(y - lastHoverY) < 2)) return;
      lastHoverMs = now; lastHoverX = x; lastHoverY = y; hasActiveHover = true;
      injectFrameJs(frame.id, altHeld
        ? `window.__laneAltMeasureAt?.(${x.toFixed(1)}, ${y.toFixed(1)});`
        : `window.__laneAltMeasureAt?.(-1, -1); window.__laneHoverAt?.(${x.toFixed(1)}, ${y.toFixed(1)});`);
    },
    onFramePickLeave: (frameId: string) => {
      if (state.kind === "inline-text-select" && state.frameId === frameId) resetToIdle();
      if (state.kind === "element-drag" && state.frameId === frameId) {
        const wasActive = state.active; resetToIdle();
        if (wasActive) injectFrameJs(frameId, "window.__laneDragEnd && window.__laneDragEnd();");
      }
      clearHover(frameId);
    },
    startRefPressDown: (ref: CanvasReference, pt: Point, mods?: ModifierFlagsLike) => {
      if (deps.currentTool() === "hand" || deps.isSpaceHeld()) return;
      camera.focusViewport(); setActiveFrameId(null);
      const m = resolvePressModifiers(mods);
      if (m.cmd || m.shift) { handledAdditivePressTs = Date.now(); deps.toggleRefInSelection(ref.id); return; }
      const multi = deps.selectedRefIds().length > 1 && deps.selectedRefIdSet().has(ref.id);
      if (!multi) deps.setSelectedRefIds([ref.id]);
      if (deps.isTurnBusy() || ref.locked) return;
      const refsById = deps.visibleRefById();
      const dragIds = multi ? deps.selectedRefIds().filter((id) => { const item = refsById.get(id); return Boolean(item && !item.locked); }) : [ref.id];
      state = {
        kind: "ref-drag", refId: ref.id, refIds: dragIds, startX: pt.x, startY: pt.y, origX: ref.x, origY: ref.y, dx: 0, dy: 0, moved: false,
        draggedBox: { id: ref.id, x: ref.x, y: ref.y, width: ref.width, height: ref.height },
        others: buildRefSnapOthers(new Set(dragIds)),
      };
      startExternalDrag(pt, { kind: "ref-drag", refId: ref.id });
    },
    startRefResizePressDown: (ref: CanvasReference, corner: ReferenceCorner, pt: Point) => {
      if (deps.isTurnBusy() || ref.locked) return;
      state = {
        kind: "ref-resize", refId: ref.id, corner, startX: pt.x, startY: pt.y, origX: ref.x, origY: ref.y,
        origW: Math.max(1, ref.width), origH: Math.max(1, ref.height), others: buildRefSnapOthers(new Set([ref.id])),
      };
      startExternalDrag(pt, { kind: "ref-resize", preview: { id: ref.id, x: ref.x, y: ref.y, width: ref.width, height: ref.height } });
    },
  };
}

export type CanvasPointerController = ReturnType<typeof createCanvasPointer>;
