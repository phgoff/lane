import { cleanup as onCleanup, colorScheme, computed, effect, signal, untracked, type WebViewRef } from "nsh";
import {
  nativePerfReportDir, nativeVectorStageDestroy, nativeVectorStageEval,
  nativeVectorStageSetCamera, nativeVectorStageSync, type VectorStageFramePayload,
} from "../bridge/core";
import type { RaceSession } from "../bridge/race";
import {
  currentPreviewRevision, framePreviewUrl, handleWebViewBridgeMessage, hasSelectedLayer,
  isDeviceChromeEnabled, isInlineEditing, isRaceArchived, pickedElements,
  raceCandidatePreviewUrl, racesForPage,
} from "../store";
import {
  frameSnapshotKeyFor, hasFrameThumbnail, hasSnapshotTilesReady, scheduleFrameSnapshotCapture,
  snapshotRevisionForPreview,
} from "../store/index";
import { currentLoopbackOrigin } from "../store/projects";
import {
  hasRaceThumbnail, isFrameInPaddedViewport, needsSnapshotTiles,
  scheduleRaceSnapshotCapture, snapshotEpochForProject,
} from "../store/snapshots";
import type { DesignFrame } from "../types";
import { chromeOffsets } from "../ui/device-catalog";
import { isMacOs } from "../ui/platform";
import {
  effectiveLiveFrameLimit, GIANT_INTERACTIVE_ZOOM, isGiantFrame, selectLiveFrameIds,
  selectLiveRaceCandidateKeys, type RaceCandidateViewportItem, type WorkspaceCamera,
} from "./workspace-camera";

export const LIVE_FRAME_LIMIT = 4;
export const RACE_SECTION_PAD_X = 40;
export const RACE_SECTION_PAD_TOP = 56;
export const RACE_SECTION_PAD_BOTTOM = 40;
export const RACE_CANDIDATE_GAP = 56;
const EMPTY_SET: ReadonlySet<string> = new Set();

export interface CanvasRaceLayout {
  race: RaceSession;
  rowIndex: number;
  roundNumber: number;
  startX: number;
  rowY: number;
  sectionX: number;
  sectionY: number;
  sectionW: number;
  sectionH: number;
  candW: number;
  candH: number;
  candFile: string;
}

interface StageCandidate extends Omit<VectorStageFramePayload, "theme"> { visible: boolean; score: number; }

function isLargeProjectFrameCached(
  slug: string,
  frame: DesignFrame,
  rev: string,
  theme: ReturnType<typeof colorScheme>,
): boolean {
  if (!hasFrameThumbnail(slug, frame, rev, theme)) return false;
  return !needsSnapshotTiles(frame.height) || hasSnapshotTilesReady(slug, frameSnapshotKeyFor(frame, rev, theme));
}

function scheduleVisibleFrameSnapshots(
  slug: string,
  frames: readonly DesignFrame[],
  sel: ReadonlySet<string>,
  cam: ReturnType<WorkspaceCamera["viewportCamera"]>,
  theme: ReturnType<typeof colorScheme>,
): void {
  const large = frames.length > 24;
  const prioritize = large && cam.zoom >= 0.25;
  const maxBatch = large ? 24 : frames.length;
  let queued = 0;
  for (const f of frames) {
    if (queued >= maxBatch) break;
    if (large && !sel.has(f.id) && !isFrameInPaddedViewport(f, cam, 0.35)) continue;
    const p = framePreviewUrl(slug, f.file), rev = p ? snapshotRevisionForPreview(p) : null;
    if (!rev || (large && isLargeProjectFrameCached(slug, f, rev, theme))) continue;
    scheduleFrameSnapshotCapture(slug, f.id, rev, theme, prioritize);
    queued += 1;
  }
}

export interface CanvasVectorStageDeps {
  slug: string;
  camera: WorkspaceCamera;
  webViewRefs: Readonly<Record<string, WebViewRef | undefined>>;
  foreground: () => boolean;
  retainWarm?: () => boolean;
  isRustSource: () => boolean;
  useMetalCanvas?: () => boolean;
  activePageId: () => string;
  currentTool: () => string;
  activeFrameId: () => string | null;
  selectedFrameIds: () => string[];
  selectedFrameIdSet: () => ReadonlySet<string>;
  workingFrameIdSet: () => ReadonlySet<string>;
  pageFrames: () => DesignFrame[];
  canvasRaceLayouts: () => CanvasRaceLayout[];
  isDraggingAny: () => boolean;
  clearHoverIfActive: () => void;
}

function resolveRaceCandidateSize(
  race: RaceSession,
  target: DesignFrame | null,
  fallbackW: number,
  fallbackH: number,
): { candW: number; candH: number } {
  const tw = typeof race.targetWidth === "number" && race.targetWidth > 0 ? race.targetWidth : undefined;
  const th = typeof race.targetHeight === "number" && race.targetHeight > 0 ? race.targetHeight : undefined;
  return {
    candW: tw ?? target?.width ?? fallbackW,
    candH: th ?? target?.height ?? fallbackH,
  };
}

const RACE_HEADER_CLEARANCE = 48;
const RACE_COLLISION_PAD_X = 48;

interface OccupiedBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function resolveRaceAnchor(frames: readonly DesignFrame[], chrome: boolean): {
  startX: number;
  baseY: number;
  candW: number;
  candH: number;
  candFile: string;
} {
  const base = frames[0] ?? null;
  let maxRight = Number.NEGATIVE_INFINITY;
  for (const f of frames) {
    const off = chromeOffsets(f, chrome);
    maxRight = Math.max(maxRight, f.x + f.width + off.padLeft + off.padRight);
  }
  const startX = Number.isFinite(maxRight) ? maxRight + 160 : 0;
  return {
    startX,
    baseY: base?.y ?? 0,
    candW: base?.width ?? 393,
    candH: base?.height ?? 852,
    candFile: base?.file ?? "pages/screen-1.html",
  };
}

function findNonOverlappingRaceY(
  x: number,
  initialY: number,
  width: number,
  height: number,
  sectionGap: number,
  occupied: readonly OccupiedBox[],
): number {
  let y = initialY;
  const maxPasses = occupied.length + 2;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let nextY: number | null = null;
    const left = x - RACE_COLLISION_PAD_X;
    const right = x + width + RACE_COLLISION_PAD_X;
    const top = y - RACE_HEADER_CLEARANCE;
    const bottom = y + height;
    for (const box of occupied) {
      if (left < box.right && right > box.left && top < box.bottom && bottom > box.top) {
        const candidateY = Math.ceil(box.bottom + sectionGap);
        if (nextY === null || candidateY > nextY) nextY = candidateY;
      }
    }
    if (nextY === null) return y;
    y = nextY;
  }
  return y;
}

interface PreparedRaceEntry {
  race: RaceSession;
  rowIndex: number;
  roundNumber: number;
  candW: number;
  candH: number;
  candFile: string;
  sectionW: number;
  sectionH: number;
  sectionGap: number;
  hasExplicitPos: boolean;
  sectionX: number;
  sectionY: number;
}

/**
 * Lays out active races without overlapping existing page frames or other races.
 * Explicitly positioned races keep their coordinates; unpositioned races are placed
 * oldest-first into collision-free vertical slots so older races stay anchored when new races start.
 */
export function computeCanvasRaceLayouts(
  races: readonly RaceSession[],
  frames: readonly DesignFrame[],
  chrome = false,
): CanvasRaceLayout[] {
  if (races.length === 0) return [];
  const { startX, baseY, candW: fallbackW, candH: fallbackH, candFile: fallbackFile } = resolveRaceAnchor(frames, chrome);
  const defaultSectionX = startX - RACE_SECTION_PAD_X;
  const defaultSectionY = baseY - RACE_SECTION_PAD_TOP;

  const occupied: OccupiedBox[] = frames.map((f) => {
    const off = chromeOffsets(f, chrome);
    return {
      left: f.x,
      top: f.y - RACE_HEADER_CLEARANCE,
      right: f.x + f.width + off.padLeft + off.padRight,
      bottom: f.y + f.height + off.padTop + off.padBottom,
    };
  });

  const prepared: PreparedRaceEntry[] = races.map((race, rowIndex) => {
    const target =
      (race.targetFrameId ? frames.find((f) => f.id === race.targetFrameId) : undefined) ??
      (race.targetFile ? frames.find((f) => f.file === race.targetFile) : undefined) ??
      null;
    const { candW, candH } = resolveRaceCandidateSize(race, target, fallbackW, fallbackH);
    const candFile = target?.file ?? race.targetFile ?? fallbackFile;
    const sectionH = candH + RACE_SECTION_PAD_TOP + RACE_SECTION_PAD_BOTTOM;
    const sectionGap = Math.max(220, Math.round(candH * 0.28));
    const contentW = race.candidates.length * candW + Math.max(0, race.candidates.length - 1) * RACE_CANDIDATE_GAP;
    const sectionW = contentW + RACE_SECTION_PAD_X * 2;
    const hasX = typeof race.canvasX === "number" && Number.isFinite(race.canvasX);
    const hasY = typeof race.canvasY === "number" && Number.isFinite(race.canvasY);
    return {
      race,
      rowIndex,
      roundNumber: races.length - rowIndex,
      candW,
      candH,
      candFile,
      sectionW,
      sectionH,
      sectionGap,
      hasExplicitPos: hasX && hasY,
      sectionX: hasX ? (race.canvasX ?? defaultSectionX) : defaultSectionX,
      sectionY: hasY ? (race.canvasY ?? defaultSectionY) : defaultSectionY,
    };
  });

  for (const entry of prepared) {
    if (!entry.hasExplicitPos) continue;
    occupied.push({
      left: entry.sectionX,
      top: entry.sectionY - RACE_HEADER_CLEARANCE,
      right: entry.sectionX + entry.sectionW,
      bottom: entry.sectionY + entry.sectionH,
    });
  }

  // Place unpositioned races oldest-first so starting a new race keeps earlier races anchored
  // and always lands the new race cleanly clear of all existing races and frames.
  for (let i = prepared.length - 1; i >= 0; i -= 1) {
    const entry = prepared[i];
    if (!entry || entry.hasExplicitPos) continue;
    entry.sectionY = findNonOverlappingRaceY(
      entry.sectionX,
      defaultSectionY,
      entry.sectionW,
      entry.sectionH,
      entry.sectionGap,
      occupied,
    );
    occupied.push({
      left: entry.sectionX,
      top: entry.sectionY - RACE_HEADER_CLEARANCE,
      right: entry.sectionX + entry.sectionW,
      bottom: entry.sectionY + entry.sectionH,
    });
  }

  return prepared.map((e) => ({
    race: e.race,
    rowIndex: e.rowIndex,
    roundNumber: e.roundNumber,
    startX: e.sectionX + RACE_SECTION_PAD_X,
    rowY: e.sectionY + RACE_SECTION_PAD_TOP,
    sectionX: e.sectionX,
    sectionY: e.sectionY,
    sectionW: e.sectionW,
    sectionH: e.sectionH,
    candW: e.candW,
    candH: e.candH,
    candFile: e.candFile,
  }));
}

export function createCanvasRaceLayouts(
  slug: string,
  pageFrames: () => DesignFrame[],
  pageId?: () => string,
) {
  return computed<CanvasRaceLayout[]>(() => {
    const races = racesForPage(slug, pageId?.()).filter(
      (s) => s.status !== "discarded" && !isRaceArchived(slug, s.raceId) && s.candidates.length > 0,
    );
    if (races.length === 0) return [];
    return computeCanvasRaceLayouts(races, pageFrames(), isDeviceChromeEnabled());
  });
}

const sameSet = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string>) =>
  Boolean(a && a.size === b.size && [...b].every((i) => a.has(i)));

function withTheme(url: string, scheme: string): string {
  try { const p = new URL(url); p.searchParams.set("theme", scheme); return p.href; }
  catch { return url; }
}

function scoreCandidate(
  entry: Omit<StageCandidate, "visible" | "score">,
  cam: ReturnType<WorkspaceCamera["vectorStageCamera"]>,
  vp: { width: number; height: number },
  isActive: boolean,
  isCurrentPrimary: boolean,
): StageCandidate {
  const sx = cam.panX + entry.worldX * cam.zoom, sy = cam.panY + entry.worldY * cam.zoom;
  const sw = entry.width * cam.zoom, sh = entry.height * cam.zoom;
  const ox = Math.max(0, Math.min(vp.width, sx + sw) - Math.max(0, sx));
  const oy = Math.max(0, Math.min(vp.height, sy + sh) - Math.max(0, sy));
  const overlap = ox * oy;
  const visible = overlap > 1;
  const cx = vp.width * 0.5, cy = vp.height * 0.5;
  const containsCenter = cx >= sx && cx <= sx + sw && cy >= sy && cy <= sy + sh;
  // Higher score wins; hysteresis keeps the current primary frame stable until another clearly dominates.
  let score = overlap;
  if (containsCenter) score += vp.width * vp.height * 0.6;
  if (isCurrentPrimary) score *= 1.25;
  if (isActive) score += 1;
  return { ...entry, visible, score };
}

function selectPrimaryPayload(cands: StageCandidate[], scheme: string): VectorStageFramePayload[] {
  let best: StageCandidate | null = null;
  for (const c of cands) {
    if (!c.visible) continue;
    if (!best || c.score > best.score) best = c;
  }
  if (!best) return [];
  return [{
    id: best.id, url: best.url, worldX: best.worldX, worldY: best.worldY,
    width: best.width, height: best.height, radius: best.radius, theme: scheme,
    selectedSelector: best.selectedSelector, selectedSelectors: best.selectedSelectors,
  }];
}

export function createCanvasVectorStage(deps: CanvasVectorStageDeps) {
  const { camera } = deps;
  const vectorStageId = `canvas-vector-stage-${deps.slug}`;
  const liveFrameIds = signal<Set<string>>(new Set());
  const focusedRaceCandidateKey = signal<string | null>(null);
  const pauseLatched = signal(false);
  const activePrimaryStageId = signal<string | null>(null);

  let committedLiveIds = new Set<string>();
  let liveTimer: ReturnType<typeof setTimeout> | undefined;
  let pauseTimer: ReturnType<typeof setTimeout> | undefined;
  let idleUnloadTimer: ReturnType<typeof setTimeout> | undefined;
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
  let warmed = false, sentVisible = false, shellPrewarmed = false;
  let lastSyncKey = "", lastPageId = "";
  const lastWebViewPaused = new Map<string, boolean>();
  let lastStagePaused: boolean | null = null;
  let wasGesturing = false, lastGestureEndAt = 0, perfSeq = 0;
  const pendingLayers = new Map<string, { slug: string; frameId: string; rawData: string; callbacks: Parameters<typeof handleWebViewBridgeMessage>[3] }>();

  onCleanup(() => {
    if (liveTimer !== undefined) clearTimeout(liveTimer);
    if (pauseTimer !== undefined) clearTimeout(pauseTimer);
    if (idleUnloadTimer !== undefined) clearTimeout(idleUnloadTimer);
    if (prewarmTimer !== undefined) clearTimeout(prewarmTimer);
    camera.setCameraFrameListener(null);
    if (isMacOs()) nativeVectorStageDestroy(vectorStageId);
  });

  const retainWarm = deps.retainWarm ?? deps.foreground;
  const isGesturing = () => camera.isDragging() || camera.isGestureActive();
  const effectiveLimit = computed(() => {
    if (!deps.isRustSource()) return LIVE_FRAME_LIMIT;
    const frames = deps.pageFrames();
    if (deps.useMetalCanvas?.() && frames.length > LIVE_FRAME_LIMIT) return 1;
    return effectiveLiveFrameLimit(frames, LIVE_FRAME_LIMIT);
  });
  const singleSelectedId = computed(() => { const ids = deps.selectedFrameIds(); return ids.length === 1 ? (ids[0] ?? null) : null; });
  const canOverviewDemote = computed(() => {
    const fid = deps.activeFrameId();
    const belowInteractive = camera.viewportCamera().zoom < GIANT_INTERACTIVE_ZOOM;
    return effectiveLimit() === 1 && deps.isRustSource() && deps.currentTool() !== "play" && !isInlineEditing() &&
      (belowInteractive || !(fid !== null && hasSelectedLayer(fid)));
  });

  effect(() => { if (deps.activeFrameId() && untracked(focusedRaceCandidateKey) !== null) focusedRaceCandidateKey.set(null); });

  const visibleCanvasRaceLayouts = computed<CanvasRaceLayout[]>((prev) => {
    if (deps.isRustSource() && !camera.initialCameraReady()) return prev && prev.length === 0 ? prev : [];
    const rows = deps.canvasRaceLayouts();
    if (rows.length <= 6) return rows;
    const cam = camera.viewportCamera(), focused = focusedRaceCandidateKey();
    const filtered = rows.filter((r) =>
      r.race.status === "running" || Boolean(focused?.startsWith(`${r.race.raceId}:`)) ||
      isFrameInPaddedViewport({ x: r.sectionX, y: r.sectionY, width: r.sectionW, height: r.sectionH }, cam),
    );
    return prev && prev.length === filtered.length && prev.every((r, i) => r === filtered[i]) ? prev : filtered;
  });

  const liveRaceCandidateKeys = computed<ReadonlySet<string>>((prev) => {
    if (!deps.foreground() || (deps.isRustSource() && !camera.initialCameraReady())) return prev && prev.size === 0 ? prev : EMPTY_SET;
    if (isGesturing() && prev) return prev;
    const rows = deps.canvasRaceLayouts();
    if (rows.length === 0) return prev && prev.size === 0 ? prev : EMPTY_SET;
    const theme = colorScheme();
    const items: RaceCandidateViewportItem[] = rows.flatMap((r) => r.race.candidates.map((c, idx) => ({
      key: `${r.race.raceId}:${c.candidateId}`,
      running: r.race.status === "running" || c.status === "running",
      hasThumbnail: hasRaceThumbnail(deps.slug, r.race.raceId, c.candidateId, theme, r.candW, r.candH, c.revision ?? 0),
      x: r.startX + idx * (r.candW + RACE_CANDIDATE_GAP), y: r.rowY, width: r.candW, height: r.candH,
    })));
    const next = selectLiveRaceCandidateKeys(items, camera.viewportCamera(), focusedRaceCandidateKey(), 2);
    return sameSet(prev, next) && prev ? prev : next;
  });

  effect(() => {
    if (!deps.isRustSource() || !camera.initialCameraReady() || isGesturing()) return;
    const theme = colorScheme();
    const metal = Boolean(deps.useMetalCanvas?.());
    // On Linux and Windows (`!metal`), live WebViews already render active frames directly;
    // avoid spawning heavy background headless Chromium captures for frames that are mounted live.
    const liveIds = metal ? EMPTY_SET : liveFrameIds();
    const framesToCapture = metal
      ? deps.pageFrames()
      : deps.pageFrames().filter((f) => !liveIds.has(f.id));
    if (framesToCapture.length > 0) {
      scheduleVisibleFrameSnapshots(deps.slug, framesToCapture, deps.selectedFrameIdSet(), camera.viewportCamera(), theme);
    }
    const liveRaceKeys = metal ? EMPTY_SET : liveRaceCandidateKeys();
    for (const r of deps.canvasRaceLayouts()) {
      if (r.race.status === "running") continue;
      for (const c of r.race.candidates) {
        if (c.status !== "running") {
          const candKey = `${r.race.raceId}:${c.candidateId}`;
          if (!metal && liveRaceKeys.has(candKey)) continue;
          scheduleRaceSnapshotCapture(deps.slug, r.race.raceId, c.candidateId, r.candFile, theme, r.candW, r.candH, c.revision ?? 0);
        }
      }
    }
  });

  const stageActive = computed(() =>
    isMacOs() && deps.foreground() && deps.isRustSource() && camera.initialCameraReady() && !isInlineEditing() &&
    !deps.isDraggingAny() && deps.currentTool() !== "play" && deps.currentTool() !== "comment",
  );
  const stageCovering = computed(() => stageActive() && camera.liveZoom() >= 0.999);
  const gestureForPause = computed(() => isGesturing() && deps.currentTool() !== "play");
  const giantFrameIds = computed(() => new Set(deps.pageFrames().filter(isGiantFrame).map((f) => f.id)));
  const isStageIdGiant = (id: string | null): boolean => {
    if (!id) return false;
    if (giantFrameIds().has(id)) return true;
    if (!id.startsWith("race:")) return false;
    const raceId = id.split(":")[1];
    const rl = deps.canvasRaceLayouts().find((r) => r.race.raceId === raceId);
    return Boolean(rl && isGiantFrame({ width: rl.candW, height: rl.candH }));
  };
  const pausePrimaryStageStatic = computed(() => deps.currentTool() !== "play" && isStageIdGiant(activePrimaryStageId()));

  effect(() => {
    if (gestureForPause()) {
      if (pauseTimer !== undefined) { clearTimeout(pauseTimer); pauseTimer = undefined; }
      if (!untracked(pauseLatched)) pauseLatched.set(true);
    } else if (untracked(pauseLatched) && pauseTimer === undefined) {
      pauseTimer = setTimeout(() => { pauseTimer = undefined; if (!untracked(gestureForPause)) pauseLatched.set(false); }, 400);
    }
  });

  effect(() => {
    void liveFrameIds();
    const g = pauseLatched(), c = stageCovering(), bg = !deps.foreground(), notPlay = deps.currentTool() !== "play", giants = giantFrameIds();
    const refs = deps.webViewRefs;
    for (const fid of lastWebViewPaused.keys()) if (!refs[fid]) lastWebViewPaused.delete(fid);
    for (const [fid, ref] of Object.entries(refs)) {
      if (!ref) continue;
      const wantPaused = g || c || bg || (notPlay && giants.has(fid));
      if (lastWebViewPaused.get(fid) !== wantPaused) {
        lastWebViewPaused.set(fid, wantPaused);
        ref.injectJavaScript(`window.__laneSetCanvasPaused?.(${wantPaused});`);
      }
    }
    const wantStagePaused = g || pausePrimaryStageStatic();
    if (isMacOs() && (warmed || c) && wantStagePaused !== lastStagePaused) {
      lastStagePaused = wantStagePaused;
      nativeVectorStageEval(vectorStageId, "", `window.__laneSetCanvasPaused?.(${wantStagePaused});`);
    }
  });

  effect(() => {
    const active = isGesturing();
    if (!active && wasGesturing) {
      lastGestureEndAt = Date.now();
      if (pendingLayers.size > 0) {
        const queued = [...pendingLayers.values()]; pendingLayers.clear();
        queueMicrotask(() => { if (!untracked(isGesturing)) for (const q of queued) handleWebViewBridgeMessage(q.slug, q.rawData, q.frameId, q.callbacks); });
      }
    }
    wasGesturing = active;
  });

  const retainDuringGesture = (single: string | null, working: ReadonlySet<string>, demote: boolean) => {
    if (liveTimer !== undefined) { clearTimeout(liveTimer); liveTimer = undefined; }
    deps.clearHoverIfActive();
    if (demote && working.size === 0) return;
    if ((demote || !single || committedLiveIds.has(single)) && [...working].every((id) => committedLiveIds.has(id))) return;
    const next = new Set(committedLiveIds);
    if (!demote && single) next.add(single);
    for (const id of working) next.add(id);
    committedLiveIds = next; liveFrameIds.set(next);
  };

  effect(() => {
    const isRust = deps.isRustSource();
    if (isRust && !camera.initialCameraReady()) return;
    const selected = deps.selectedFrameIdSet(), single = singleSelectedId(), working = deps.workingFrameIdSet();
    const limit = effectiveLimit(), demote = canOverviewDemote();
    void snapshotEpochForProject(deps.slug);
    if (isGesturing()) { retainDuringGesture(single, working, demote); return; }
    if (liveTimer !== undefined) clearTimeout(liveTimer);
    const frames = deps.pageFrames(), vp = camera.viewportCamera(), theme = untracked(colorScheme);
    const byId = isRust ? new Map(frames.map((i) => [i.id, i])) : null;
    const hasThumb = byId ? (cand: Pick<DesignFrame, "id" | "x" | "y" | "width" | "height">) => {
      const full = byId.get(cand.id), p = full ? untracked(() => framePreviewUrl(deps.slug, full.file, undefined)) : null;
      const rev = p ? snapshotRevisionForPreview(p) : null;
      return Boolean(full && rev && untracked(() => hasFrameThumbnail(deps.slug, full, rev, theme)));
    } : undefined;
    const commit = () => {
      liveTimer = undefined;
      const next = selectLiveFrameIds(frames, vp, selected, working, limit, { previousLiveIds: committedLiveIds, hasCachedThumbnail: hasThumb, allowOverviewDemote: demote });
      if (!sameSet(committedLiveIds, next)) { committedLiveIds = next; liveFrameIds.set(next); }
    };
    const recent = Date.now() - lastGestureEndAt < 450;
    const needSel = (!demote || vp.zoom >= GIANT_INTERACTIVE_ZOOM) && single !== null && !committedLiveIds.has(single) && !(demote && recent);
    if ((committedLiveIds.size === 0 && !recent) || needSel || [...working].some((id) => !committedLiveIds.has(id))) commit();
    else liveTimer = setTimeout(commit, demote && recent ? 420 : 140);
  });

  const syncStageCamera = (px: number, py: number, z: number, active: boolean, force = false) => {
    if (!isMacOs() || (!warmed && !sentVisible) || (!force && z < 0.86 && !sentVisible)) return;
    const vp = untracked(camera.viewportSize);
    sentVisible = active && z >= 0.86;
    nativeVectorStageSetCamera(vectorStageId, px, py, z, vp.width, vp.height, active);
  };
  if (isMacOs()) {
    camera.setCameraFrameListener((px, py, z) => syncStageCamera(px, py, z, untracked(stageActive)));
  }
  effect(() => {
    if (!isMacOs()) return;
    void camera.viewportSize();
    syncStageCamera(camera.panX, camera.panY, camera.zoom, stageActive(), true);
  });

  const clearIdleUnload = () => {
    if (idleUnloadTimer !== undefined) { clearTimeout(idleUnloadTimer); idleUnloadTimer = undefined; }
  };

  const unloadStageNow = (origin: string, destroy = false) => {
    clearIdleUnload();
    if (!isMacOs() || (!warmed && !(destroy && shellPrewarmed))) return;
    warmed = false; sentVisible = false; lastSyncKey = ""; lastStagePaused = null;
    if (untracked(activePrimaryStageId) !== null) activePrimaryStageId.set(null);
    if (destroy) {
      shellPrewarmed = false;
      nativeVectorStageEval(vectorStageId, "__DESTROY_IDLE__", "");
    } else {
      nativeVectorStageSync(vectorStageId, origin, []);
    }
  };

  const collectCandidates = (cam: ReturnType<WorkspaceCamera["vectorStageCamera"]>, vp: { width: number; height: number }, scheme: string, chrome: boolean, currentPrimary: string | null): StageCandidate[] => {
    const picked = pickedElements(), activeId = deps.activeFrameId(), working = deps.workingFrameIdSet(), out: StageCandidate[] = [];
    for (const f of deps.pageFrames()) {
      if (working.has(f.id)) continue;
      const off = chromeOffsets(f, chrome);
      const wx = f.x - cam.worldOriginX + off.padLeft, wy = f.y - cam.worldOriginY + off.padTop;
      const sx = cam.panX + wx * cam.zoom, sy = cam.panY + wy * cam.zoom;
      if (sx + f.width * cam.zoom <= 0 || sy + f.height * cam.zoom <= 0 || sx >= vp.width || sy >= vp.height) continue;
      const p = framePreviewUrl(deps.slug, f.file);
      if (!p) continue;
      const isAct = activeId === f.id;
      out.push(scoreCandidate({
        id: f.id, url: withTheme(p, scheme), worldX: wx, worldY: wy,
        width: f.width, height: f.height, radius: chrome ? off.innerRadius : (f.borderRadius ?? 2),
        selectedSelector: isAct ? (picked[0]?.selector ?? null) : null, selectedSelectors: isAct ? picked.map((x) => x.selector) : [],
      }, cam, vp, isAct, currentPrimary === f.id));
    }
    for (const rl of deps.canvasRaceLayouts()) {
      if (rl.race.status === "running") continue;
      rl.race.candidates.forEach((c, idx) => {
        if (c.status === "running") return;
        const p = raceCandidatePreviewUrl(deps.slug, rl.race.raceId, c.candidateId, rl.candFile, null, `r${c.revision ?? 0}:${c.status}`);
        const raceKey = `race:${rl.race.raceId}:${c.candidateId}`;
        if (p) out.push(scoreCandidate({
          id: raceKey, url: withTheme(p, scheme),
          worldX: rl.startX + idx * (rl.candW + RACE_CANDIDATE_GAP) - cam.worldOriginX, worldY: rl.rowY - cam.worldOriginY,
          width: rl.candW, height: rl.candH, radius: 8, selectedSelector: null, selectedSelectors: [],
        }, cam, vp, false, currentPrimary === raceKey));
      });
    }
    return out;
  };

  const scheduleIdleUnload = (origin: string) => {
    if ((!warmed && !shellPrewarmed) || idleUnloadTimer !== undefined) return;
    const overviewMode = camera.zoom < 0.35;
    idleUnloadTimer = setTimeout(() => {
      idleUnloadTimer = undefined;
      if (camera.zoom < 0.35) unloadStageNow(origin, true);
      else if (camera.zoom < 0.80) unloadStageNow(origin, false);
    }, overviewMode ? 3500 : 6000);
  };

  const canSyncStage = (origin: string | null, vp: { width: number; height: number }) =>
    isMacOs() && Boolean(origin) && deps.isRustSource() && deps.foreground() && camera.initialCameraReady() &&
    deps.currentTool() !== "play" && vp.width >= 16 && vp.height >= 16;

  effect(() => {
    const origin = currentLoopbackOrigin(), vp = camera.viewportSize();
    const z = camera.viewportCamera().zoom;
    // Only prewarm the vector stage shell once zoomed past overview (>= 40%), so 20% overview
    // and 1,000-frame projects spawn zero idle WebKit.GPU/WebContent processes on open.
    if (shellPrewarmed || z < 0.40 || !canSyncStage(origin, vp) || isGesturing()) {
      if (prewarmTimer !== undefined) { clearTimeout(prewarmTimer); prewarmTimer = undefined; }
      return;
    }
    if (prewarmTimer === undefined) {
      prewarmTimer = setTimeout(() => {
        prewarmTimer = undefined;
        if (!shellPrewarmed && camera.zoom >= 0.40 && !untracked(isGesturing)) {
          shellPrewarmed = true;
          nativeVectorStageEval(vectorStageId, "__PREWARM__", "");
        }
      }, 450);
    }
  });

  effect(() => {
    const origin = currentLoopbackOrigin(), cam = camera.vectorStageCamera(), vp = camera.viewportSize();
    const chrome = isDeviceChromeEnabled(), scheme = colorScheme(), pageId = deps.activePageId();
    void currentPreviewRevision();
    if (!canSyncStage(origin, vp) || !origin) return;
    if (lastPageId && lastPageId !== pageId) { lastPageId = pageId; unloadStageNow(origin); return; }
    lastPageId = pageId;
    if (cam.zoom < 0.86) { if (cam.zoom < 0.80) scheduleIdleUnload(origin); return; }
    clearIdleUnload();
    const payloads = selectPrimaryPayload(collectCandidates(cam, vp, scheme, chrome, untracked(activePrimaryStageId)), scheme);
    const nextPrimaryId = payloads[0]?.id ?? null;
    if (untracked(activePrimaryStageId) !== nextPrimaryId) activePrimaryStageId.set(nextPrimaryId);
    if (payloads.length === 0) return;
    const nextKey = `${origin}|${JSON.stringify(payloads)}`;
    const wasWarmed = warmed;
    warmed = true;
    if (nextKey !== lastSyncKey) {
      lastSyncKey = nextKey;
      nativeVectorStageSync(vectorStageId, origin, payloads);
      if (!wasWarmed) {
        const wantStagePaused = untracked(pauseLatched) || untracked(pausePrimaryStageStatic);
        lastStagePaused = wantStagePaused;
        nativeVectorStageEval(vectorStageId, "", `window.__laneSetCanvasPaused?.(${wantStagePaused});`);
      }
      if (camera.zoom >= 0.86 || sentVisible) syncStageCamera(camera.panX, camera.panY, camera.zoom, untracked(stageActive));
    }
  });

  const perfReportEnabled = nativePerfReportDir().length > 0;
  return {
    vectorStageId, liveFrameIds, focusedRaceCandidateKey, visibleCanvasRaceLayouts, liveRaceCandidateKeys, perfReportEnabled,
    runPerfGesture: (phase: string, mode: "pan" | "pinch-rt" | "pinch-in", total: number, step: number, pivot: readonly [number, number] = [0.5, 0.5]) => {
      if (!perfReportEnabled) return;
      const vp = untracked(camera.viewportSize), o = camera.viewportPageOrigin;
      const center = { x: o.x + vp.width * pivot[0], y: o.y + vp.height * pivot[1] };
      if (isMacOs()) {
        nativeVectorStageEval(vectorStageId, "__PERF_START__", JSON.stringify({ phase, frames: total, file: `perf-${++perfSeq}-${phase}.json` }));
      }
      let i = 0;
      const tick = () => {
        if (i >= total) return;
        const dir = mode === "pinch-in" || i < total / 2 ? 1 : -1;
        if (mode === "pan") camera.onViewportWheel({ delta: { x: step * 0.7 * dir, y: step * dir }, deltaMode: "points", modifiers: { shift: false, control: false, alt: false, platform: false, altGraph: false }, pagePosition: center });
        else camera.onViewportPinch({ delta: step * dir, pagePosition: center });
        i++; requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    },
    shouldMountLiveWebView: (f: DesignFrame) => {
      if (!retainWarm() || (deps.isRustSource() && !camera.initialCameraReady())) return false;
      if (deps.workingFrameIdSet().has(f.id)) return true;
      if (canOverviewDemote()) return liveFrameIds().has(f.id);
      return deps.pageFrames().length <= effectiveLimit() || liveFrameIds().has(f.id) || singleSelectedId() === f.id;
    },
    shouldPauseWebViewNow: (frameId?: string) =>
      untracked(pauseLatched) || !untracked(deps.foreground) || (untracked(isGesturing) && untracked(deps.currentTool) !== "play") ||
      untracked(stageCovering) || (untracked(deps.currentTool) !== "play" && Boolean(frameId && untracked(giantFrameIds).has(frameId))),
    deferLayersIfGesturing: (frameId: string, rawData: string, callbacks: Parameters<typeof handleWebViewBridgeMessage>[3]) => {
      if (untracked(isGesturing) && rawData.includes('"design:layers"')) { pendingLayers.set(frameId, { slug: deps.slug, frameId, rawData, callbacks }); return true; }
      return false;
    },
    mirrorJs: (frameId: string, script: string) => { if (isMacOs() && camera.zoom >= 0.995 && untracked(stageActive)) nativeVectorStageEval(vectorStageId, frameId, script); },
    isStageCoveringFrame: (frameId: string) => isMacOs() && stageCovering() && activePrimaryStageId() === frameId,
    unlock120Hz: () => { if (isMacOs()) nativeVectorStageEval(vectorStageId, "__UNLOCK_120HZ__", ""); },
    focusNativeWebView: (frameId: string) => { if (isMacOs()) nativeVectorStageEval(vectorStageId, "__FOCUS_WEBVIEW__", `frame-webview-${frameId}`); },
  };
}

export type CanvasVectorStage = ReturnType<typeof createCanvasVectorStage>;
