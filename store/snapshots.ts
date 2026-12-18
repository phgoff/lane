import { batch, colorScheme, Image, platform, signal, untracked, type Signal } from "nsh";
import {
  nativeRendererMode,
  nativeSnapshotCaptureFrame,
  nativeSnapshotCaptureRaceCandidate,
  nativeSnapshotCloneFrame,
  nativeSnapshotIndex,
  nativeSnapshotWaitReady,
} from "../bridge/core";
import type { DesignFrame } from "../types";
import { currentLoopbackOrigin, projectBySlug } from "./projects";
import { isMacOs } from "../ui/platform";

export type ThumbnailLodTier = "hi" | "lo";

export const SNAPSHOT_TILE_HEIGHT = 720;
export const SNAPSHOT_TILE_MIN_HEIGHT = 0;

/**
 * Only macOS produces native 2x vertical `-r0..rN` tile strips; Linux and Windows
 * capture a single overview PNG via headless Chromium, so never require tiles there.
 */
export function supportsSnapshotTiles(os: string = platform.os): boolean {
  return isMacOs(os);
}

export function needsSnapshotTiles(height: number, os: string = platform.os): boolean {
  return supportsSnapshotTiles(os) && height > SNAPSHOT_TILE_MIN_HEIGHT;
}

const frameMapByList = new WeakMap<readonly DesignFrame[], Map<string, DesignFrame>>();

function lookupProjectFrame(slug: string, frameId: string): DesignFrame | undefined {
  const frames = projectBySlug(slug)?.project.frames;
  if (!frames) return undefined;
  let byId = frameMapByList.get(frames);
  if (!byId) {
    byId = new Map(frames.map((item) => [item.id, item]));
    frameMapByList.set(frames, byId);
  }
  return byId.get(frameId);
}

export interface SnapshotTile {
  readonly index: number;
  readonly y: number;
  readonly height: number;
  readonly url: string;
}

export function snapshotKeyFromUrl(url: string | null): string | null {
  if (!url) return null;
  const match = /\/design-thumbs\/[^/]+\/([^/?#]+?)(?:-lo\.jpg|\.(?:png|jpg))$/u.exec(url);
  const encoded = match?.[1];
  return encoded ? decodeURIComponent(encoded) : null;
}

export function snapshotTilesForBaseUrl(
  baseUrl: string | null,
  frameHeight: number,
): SnapshotTile[] {
  if (!baseUrl || frameHeight <= SNAPSHOT_TILE_MIN_HEIGHT) return [];
  const stem = baseUrl.replace(/(?:-lo\.jpg|\.(?:png|jpg))$/u, "");
  if (!stem || stem === baseUrl) return [];
  const tiles: SnapshotTile[] = [];
  const count = Math.ceil(frameHeight / SNAPSHOT_TILE_HEIGHT);
  for (let index = 0; index < count; index++) {
    const y = index * SNAPSHOT_TILE_HEIGHT;
    const height = Math.min(SNAPSHOT_TILE_HEIGHT, frameHeight - y);
    if (height <= 0) break;
    tiles.push({ index, y, height, url: `${stem}-r${index}.png` });
  }
  return tiles;
}

export const snapshotsByProject = signal<Record<string, Record<string, boolean>>>({});

// Fast O(1) key-set index per project so incremental capture flushes never shallow-clone
// an 8,000-key JS object every 60ms (preventing QuickJS property-shape realloc storms).
const snapshotKeySetsByProject = new Map<string, Set<string>>();
// Per-key reactive signals so individual frame/race thumbnails only re-run when their own key changes.
const keySignalsByProject = new Map<string, Map<string, Signal<boolean>>>();
const tiledKeysByProject = new Map<string, Set<string>>();
const tileReadySignalsByProject = new Map<string, Map<string, Signal<boolean>>>();
// Incremental O(1) index: slug -> Map<frameThemeSlotKey, newestSnapshotKey>.
const latestByFrameTheme = new Map<string, Map<string, string>>();
const latestSignalsByProject = new Map<string, Map<string, Signal<string | null>>>();
// Lightweight per-project revision counter used only by the central live-WebView schedulers.
const projectEpochSignals = new Map<string, Signal<number>>();

function getProjectEpochSignal(slug: string): Signal<number> {
  let sig = projectEpochSignals.get(slug);
  if (!sig) {
    sig = signal(0);
    projectEpochSignals.set(slug, sig);
  }
  return sig;
}

export function snapshotEpochForProject(slug: string): number {
  return getProjectEpochSignal(slug)();
}

export function hasSnapshotTilesReady(slug: string, key: string): boolean {
  let byKey = tileReadySignalsByProject.get(slug);
  if (!byKey) {
    byKey = new Map();
    tileReadySignalsByProject.set(slug, byKey);
  }
  let sig = byKey.get(key);
  if (!sig) {
    const initial = tiledKeysByProject.get(slug)?.has(key) === true;
    sig = signal(initial);
    byKey.set(key, sig);
  }
  return sig();
}

function prefetchUrlBounded(url: string, maxSize: number): void {
  if (prefetchedUrls.has(url)) return;
  prefetchedUrls.add(url);
  if (prefetchedUrls.size > maxSize) {
    const oldest = prefetchedUrls.values().next().value;
    if (oldest) prefetchedUrls.delete(oldest);
  }
  void Image.prefetch(url).catch(() => {
    prefetchedUrls.delete(url);
  });
}

function markSnapshotTilesReady(slug: string, key: string): void {
  let tiledSet = tiledKeysByProject.get(slug);
  if (!tiledSet) {
    tiledSet = new Set();
    tiledKeysByProject.set(slug, tiledSet);
  }
  const added = !tiledSet.has(key);
  tiledSet.add(key);
  const sig = tileReadySignalsByProject.get(slug)?.get(key);
  if (sig && !untracked(sig)) {
    sig.set(true);
  }
  if (added) {
    getProjectEpochSignal(slug).update((n) => n + 1);
  }
}

/**
 * O(1) non-allocating cache check for hot schedulers (avoids allocating per-frame
 * reactive signals when scanning 1,000+ frames on open or camera settle).
 */
export function isFrameSnapshotCachedFast(
  slug: string,
  frame: Pick<DesignFrame, "id" | "width" | "height">,
  revision: string,
  theme: string,
): boolean {
  const key = snapshotKey(frame.id, revision, theme, frame.width, frame.height);
  if (!snapshotKeySetsByProject.get(slug)?.has(key)) return false;
  if (!needsSnapshotTiles(frame.height)) return true;
  return tiledKeysByProject.get(slug)?.has(key) === true;
}

export function frameSnapshotKeyFor(
  frame: Pick<DesignFrame, "id" | "width" | "height">,
  revision: string,
  theme: string,
): string {
  return snapshotKey(frame.id, revision, theme, frame.width, frame.height);
}

export function hasSnapshotKey(slug: string, key: string): boolean {
  let byKey = keySignalsByProject.get(slug);
  if (!byKey) {
    byKey = new Map();
    keySignalsByProject.set(slug, byKey);
  }
  let sig = byKey.get(key);
  if (!sig) {
    const initial = snapshotKeySetsByProject.get(slug)?.has(key) === true;
    sig = signal(initial);
    byKey.set(key, sig);
  }
  return sig();
}

function frameThemeSlotKey(frameId: string, theme: string, width: number, height: number): string {
  const sanitizedId = frameId.replace(/[^a-zA-Z0-9._-]/gu, "_");
  return `${sanitizedId}\0${theme}\0${Math.round(width)}x${Math.round(height)}`;
}

function parseFrameSnapshotSlot(key: string): string | null {
  // Revision tokens never contain `-`, so the split before `-(light|dark)-WxH` is unambiguous.
  const match = /^wk-(.+)-([^-]+)-(light|dark)-(\d+x\d+)$/.exec(key);
  if (!match) return null;
  return `${match[1]}\0${match[3]}\0${match[4]}`;
}

function latestFrameSnapshotKey(
  slug: string,
  frame: Pick<DesignFrame, "id" | "width" | "height">,
  theme: string,
): string | null {
  const slot = frameThemeSlotKey(frame.id, theme, frame.width, frame.height);
  let bySlot = latestSignalsByProject.get(slug);
  if (!bySlot) {
    bySlot = new Map();
    latestSignalsByProject.set(slug, bySlot);
  }
  let sig = bySlot.get(slot);
  if (!sig) {
    const initial = latestByFrameTheme.get(slug)?.get(slot) ?? null;
    sig = signal<string | null>(initial);
    bySlot.set(slot, sig);
  }
  return sig();
}

function thumbnailUrlForKey(
  slug: string,
  key: string,
  tier: ThumbnailLodTier = "hi",
): string | null {
  const origin = currentLoopbackOrigin();
  if (!origin) return null;
  const suffix = tier === "lo" ? "-lo.jpg" : ".png";
  return `${origin}/design-thumbs/${encodeURIComponent(slug)}/${encodeURIComponent(key)}${suffix}`;
}

function replaceProjectSnapshots(slug: string, keys: readonly string[]): void {
  const snapshots: Record<string, boolean> = {};
  const nextSet = new Set<string>();
  const nextLatest = new Map<string, string>();
  for (const key of keys) {
    snapshots[key] = true;
    nextSet.add(key);
    const slot = parseFrameSnapshotSlot(key);
    if (slot) {
      const existing = nextLatest.get(slot);
      if (!existing || key > existing) {
        nextLatest.set(slot, key);
      }
    }
  }
  snapshotKeySetsByProject.set(slug, nextSet);
  latestByFrameTheme.set(slug, nextLatest);
  batch(() => {
    snapshotsByProject.update((projects) => ({ ...projects, [slug]: snapshots }));
    const byKey = keySignalsByProject.get(slug);
    if (byKey) {
      const shouldPrune = byKey.size > 128;
      for (const [key, sig] of byKey) {
        const present = nextSet.has(key);
        if (untracked(sig) !== present) sig.set(present);
        if (shouldPrune && !present) byKey.delete(key);
      }
    }
    const byTile = tileReadySignalsByProject.get(slug);
    if (byTile && byTile.size > 128) {
      const tiledNow = tiledKeysByProject.get(slug);
      for (const [key, sig] of byTile) {
        if (!tiledNow?.has(key) && !nextSet.has(key)) {
          if (untracked(sig)) sig.set(false);
          byTile.delete(key);
        }
      }
    }
    const bySlot = latestSignalsByProject.get(slug);
    if (bySlot) {
      for (const [slot, sig] of bySlot) {
        const nextKey = nextLatest.get(slot) ?? null;
        if (untracked(sig) !== nextKey) sig.set(nextKey);
      }
    }
    getProjectEpochSignal(slug).update((n) => n + 1);
  });
}

function addProjectSnapshotKeys(slug: string, keys: readonly string[]): void {
  if (keys.length === 0) return;
  let keySet = snapshotKeySetsByProject.get(slug);
  if (!keySet) {
    keySet = new Set();
    snapshotKeySetsByProject.set(slug, keySet);
  }
  const added: string[] = [];
  for (const key of keys) {
    if (!keySet.has(key)) {
      keySet.add(key);
      added.push(key);
    }
  }
  if (added.length === 0) return;

  let latestMap = latestByFrameTheme.get(slug);
  if (!latestMap) {
    latestMap = new Map();
    latestByFrameTheme.set(slug, latestMap);
  }
  const updatedSlots: Array<[string, string]> = [];
  for (const key of added) {
    const slot = parseFrameSnapshotSlot(key);
    if (slot) {
      const existing = latestMap.get(slot);
      if (!existing || key > existing) {
        latestMap.set(slot, key);
        updatedSlots.push([slot, key]);
      }
    }
  }
  batch(() => {
    // Update existing slug record in place so 4,000-frame capture flushes never clone an
    // 8,000-key dictionary every 60ms; only allocate a new slug bucket when absent.
    const existingRec = untracked(() => snapshotsByProject()[slug]);
    if (existingRec) {
      for (const key of added) existingRec[key] = true;
    } else {
      const created: Record<string, boolean> = {};
      for (const key of added) created[key] = true;
      snapshotsByProject.update((projects) => ({ ...projects, [slug]: created }));
    }
    const byKey = keySignalsByProject.get(slug);
    if (byKey) {
      for (const key of added) {
        const sig = byKey.get(key);
        if (sig && !untracked(sig)) sig.set(true);
      }
    }
    const bySlot = latestSignalsByProject.get(slug);
    if (bySlot) {
      for (const [slot, key] of updatedSlots) {
        const sig = bySlot.get(slot);
        if (sig && untracked(sig) !== key) sig.set(key);
      }
    }
    getProjectEpochSignal(slug).update((n) => n + 1);
  });
}

const STARTUP_REFRESH_DELAYS_MS = [120, 400, 1000] as const;
const SNAPSHOT_WAIT_TIMEOUT_MS = 10_000;
const FALLBACK_POLL_DELAYS_MS = [120, 400, 1200] as const;
const startupRefreshTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
const inFlightKeyWaits = new Set<string>();
const prefetchedUrls = new Set<string>();

export function snapshotKey(
  frameId: string,
  revision: string,
  theme: string,
  width: number,
  height: number,
): string {
  return `wk-${frameId}-${revision}-${theme}-${Math.round(width)}x${Math.round(height)}`
    .replace(/[^a-zA-Z0-9._-]/gu, "_");
}

export function snapshotRevisionForPreview(previewUrl: string): string | null {
  const fileRevision = /[?&]v=([^&#]+)/.exec(previewUrl)?.[1];
  return fileRevision ? decodeURIComponent(fileRevision) : null;
}

function sameSnapshotKeys(
  prev: ReadonlySet<string> | undefined,
  keys: readonly string[],
): boolean {
  if (!prev) return keys.length === 0;
  if (prev.size !== keys.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (!prev.has(keys[i])) return false;
  }
  return true;
}

function selectActivePrefetchKeys(slug: string, keys: readonly string[]): string[] {
  if (keys.length === 0) return [];
  const frames = untracked(() => projectBySlug(slug)?.project.frames ?? []);
  const theme = untracked(colorScheme);
  const latestMap = latestByFrameTheme.get(slug);
  const filterSet = keys.length < (latestMap?.size ?? 0) ? new Set(keys) : null;
  const selected: string[] = [];
  const seen = new Set<string>();
  if (latestMap && latestMap.size > 0) {
    for (const frame of frames) {
      if (selected.length >= 8) break;
      const newest = latestMap.get(frameThemeSlotKey(frame.id, theme, frame.width, frame.height));
      if (!newest) continue;
      if (filterSet && !filterSet.has(newest)) continue;
      seen.add(newest);
      selected.push(newest);
    }
  }
  const themeTag = `-${theme}-`;
  for (const key of keys) {
    if (selected.length >= 16) break;
    if (!key.startsWith("wk-race-") || !key.includes(themeTag) || seen.has(key)) continue;
    seen.add(key);
    selected.push(key);
  }
  return selected;
}

function prefetchSnapshotKeys(slug: string, keys: readonly string[]): void {
  // When the native Metal compositor is active, tiles decode directly from disk via ImageIO;
  // prefetching full-res PNGs into NSH's CoreAnimation image cache duplicates ~60-120 MB of CG Raster Data.
  if (platform.os === "macos") {
    try {
      if (nativeRendererMode() !== "dom") return;
    } catch {
      return;
    }
  }
  const origin = untracked(currentLoopbackOrigin);
  if (!origin || typeof Image?.prefetch !== "function") return;
  const activeKeys = selectActivePrefetchKeys(slug, keys).slice(0, 8);
  for (const key of activeKeys) {
    const url = `${origin}/design-thumbs/${encodeURIComponent(slug)}/${encodeURIComponent(key)}.png`;
    prefetchUrlBounded(url, 16);
  }
}

function clearPendingReadyFlush(slug: string): void {
  const bucket = pendingReadyBySlug.get(slug);
  if (!bucket) return;
  if (bucket.timer !== undefined) clearTimeout(bucket.timer);
  pendingReadyBySlug.delete(slug);
}

function syncSnapshotList(slug: string): string[] {
  try {
    clearPendingReadyFlush(slug);
    const { keys, tiledKeys } = nativeSnapshotIndex(slug);
    const current = snapshotKeySetsByProject.get(slug);
    const prevTiled = tiledKeysByProject.get(slug);
    const nextTiled = new Set(tiledKeys);
    const keysChanged = !sameSnapshotKeys(current, keys);
    const tiledChanged = !sameSnapshotKeys(prevTiled, tiledKeys);
    tiledKeysByProject.set(slug, nextTiled);
    batch(() => {
      if (keysChanged) {
        replaceProjectSnapshots(slug, keys);
        prefetchSnapshotKeys(slug, keys);
      } else if (tiledChanged) {
        getProjectEpochSignal(slug).update((n) => n + 1);
      }
      const subscribed = tileReadySignalsByProject.get(slug);
      if (subscribed) {
        for (const [key, sig] of subscribed) {
          const ready = nextTiled.has(key);
          if (untracked(sig) !== ready) sig.set(ready);
        }
      }
    });
    return keys;
  } catch {
    return [];
  }
}

export function releaseProjectSnapshotSignals(slug: string): void {
  const timers = startupRefreshTimers.get(slug);
  if (timers) {
    for (const timer of timers) clearTimeout(timer);
    startupRefreshTimers.delete(slug);
  }
  const byKey = keySignalsByProject.get(slug);
  if (byKey && byKey.size > 0) {
    const active = snapshotKeySetsByProject.get(slug);
    for (const key of byKey.keys()) {
      if (!active?.has(key)) byKey.delete(key);
    }
    if (byKey.size === 0) keySignalsByProject.delete(slug);
  }
  const byTile = tileReadySignalsByProject.get(slug);
  if (byTile && byTile.size > 0) {
    const tiled = tiledKeysByProject.get(slug);
    for (const key of byTile.keys()) {
      if (!tiled?.has(key)) byTile.delete(key);
    }
    if (byTile.size === 0) tileReadySignalsByProject.delete(slug);
  }
}

/** Single-shot snapshot index sync without startup follow-up timers (for launcher cards). */
export function syncSnapshotsOnceForProject(slug: string): void {
  syncSnapshotList(slug);
}

export function refreshSnapshotsForProject(slug: string): void {
  syncSnapshotList(slug);
  const existing = startupRefreshTimers.get(slug);
  if (existing) {
    for (const timer of existing) clearTimeout(timer);
  }
  // Bounded startup refreshes handle partial cache publication while early captures settle.
  const timers: ReturnType<typeof setTimeout>[] = [];
  for (const delay of STARTUP_REFRESH_DELAYS_MS) {
    timers.push(setTimeout(() => {
      syncSnapshotList(slug);
    }, delay));
  }
  startupRefreshTimers.set(slug, timers);
}

export function cloneFrameSnapshots(
  sourceSlug: string,
  sourceFrameId: string,
  sourceRevision: string,
  targetSlug: string,
  targetFrameId: string,
  targetRevision: string,
  width: number,
  height: number,
): string[] {
  const keys = nativeSnapshotCloneFrame(
    sourceSlug,
    sourceFrameId,
    sourceRevision,
    targetSlug,
    targetFrameId,
    targetRevision,
    width,
    height,
  );
  if (keys.length > 0) {
    addProjectSnapshotKeys(targetSlug, keys);
    prefetchSnapshotKeys(targetSlug, keys);
  }
  return keys;
}

export function hasFrameThumbnail(
  slug: string,
  frame: Pick<DesignFrame, "id" | "width" | "height">,
  revision: string,
  theme: string,
): boolean {
  const key = snapshotKey(frame.id, revision, theme, frame.width, frame.height);
  return hasSnapshotKey(slug, key);
}

export function frameThumbnailUrl(
  slug: string,
  frame: Pick<DesignFrame, "id" | "width" | "height">,
  revision: string,
  theme: string,
  tier: ThumbnailLodTier = "hi",
): string | null {
  const key = snapshotKey(frame.id, revision, theme, frame.width, frame.height);
  if (!hasSnapshotKey(slug, key)) return null;
  return thumbnailUrlForKey(slug, key, tier);
}

/**
 * Resolve the newest persisted thumbnail for a frame without requiring the
 * file revision to have been synchronised first. This is used during startup,
 * when the snapshot index can be available before the frame-server revision
 * map is populated.
 */
export function latestFrameThumbnailUrl(
  slug: string,
  frame: DesignFrame,
  theme: string,
  tier: ThumbnailLodTier = "hi",
): string | null {
  if (theme !== "light" && theme !== "dark") return null;
  const key = latestFrameSnapshotKey(slug, frame, theme);
  return key ? thumbnailUrlForKey(slug, key, tier) : null;
}

/**
 * Resolves the best cached snapshot key for a frame in O(1) without allocating
 * per-key reactive signals (used by the native Metal canvas scene builder).
 */
export function resolveFrameSnapshotKeyFast(
  slug: string,
  frame: Pick<DesignFrame, "id" | "width" | "height">,
  revision: string | null,
  theme: string,
): string {
  const keySet = snapshotKeySetsByProject.get(slug);
  if (revision && keySet) {
    const exact = snapshotKey(frame.id, revision, theme, frame.width, frame.height);
    if (keySet.has(exact)) return exact;
  }
  const slot = frameThemeSlotKey(frame.id, theme, frame.width, frame.height);
  return latestByFrameTheme.get(slug)?.get(slot) ?? "";
}

export function resolveRaceSnapshotKeyFast(
  slug: string,
  raceId: string,
  candidateId: string,
  theme: string,
  width: number,
  height: number,
  revision = 0,
): string {
  const key = raceSnapshotKey(raceId, candidateId, theme, width, height, revision);
  return snapshotKeySetsByProject.get(slug)?.has(key) === true ? key : "";
}

export function raceSnapshotKey(
  raceId: string,
  candidateId: string,
  theme: string,
  width: number,
  height: number,
  revision = 0,
): string {
  const revPart = revision > 0 ? `-v${Math.floor(revision)}` : "";
  return `wk-race-${raceId}-${candidateId}${revPart}-${theme}-${Math.round(width)}x${Math.round(height)}`
    .replace(/[^a-zA-Z0-9._-]/gu, "_");
}

export function hasRaceThumbnail(
  slug: string,
  raceId: string,
  candidateId: string,
  theme: string,
  width: number,
  height: number,
  revision = 0,
): boolean {
  const key = raceSnapshotKey(raceId, candidateId, theme, width, height, revision);
  return hasSnapshotKey(slug, key);
}

export function raceThumbnailUrl(
  slug: string,
  raceId: string,
  candidateId: string,
  theme: string,
  width: number,
  height: number,
  tier: ThumbnailLodTier = "hi",
  revision = 0,
): string | null {
  const key = raceSnapshotKey(raceId, candidateId, theme, width, height, revision);
  if (!hasSnapshotKey(slug, key)) return null;
  return thumbnailUrlForKey(slug, key, tier);
}

export function scheduleRaceSnapshotCapture(
  slug: string,
  raceId: string,
  candidateId: string,
  file: string,
  theme: string,
  width: number,
  height: number,
  revision = 0,
): void {
  if (theme !== "light" && theme !== "dark") return;
  const rev = Math.max(0, Math.floor(revision));
  const expectedKey = raceSnapshotKey(raceId, candidateId, theme, width, height, rev);
  const needsTiles = needsSnapshotTiles(height);
  const cached = snapshotKeySetsByProject.get(slug)?.has(expectedKey) === true;
  const tilesDone = !needsTiles || tiledKeysByProject.get(slug)?.has(expectedKey) === true;
  if (cached && tilesDone) return;
  pendingCaptures.set(JSON.stringify(["race", slug, raceId, candidateId, rev, theme]), {
    kind: "race",
    slug,
    raceId,
    candidateId,
    file,
    theme,
    width,
    height,
    revision: rev,
    expectedKey,
  });
  captureTimer ??= setTimeout(drainSnapshotQueue, nextDrainDelayMs());
}

type SnapshotCapture =
  | {
      kind: "frame";
      slug: string;
      frameId: string;
      revision: string;
      theme: Parameters<typeof nativeSnapshotCaptureFrame>[3];
    }
  | {
      kind: "race";
      slug: string;
      raceId: string;
      candidateId: string;
      file: string;
      theme: string;
      width: number;
      height: number;
      revision: number;
      expectedKey: string;
    };

const GESTURE_DEFER_MS = 350;
const COLD_BATCH_DELAY_MS = 0;
const FOLLOWUP_DRAIN_DELAY_MS = 16;
// Keep in-flight native capture waits strictly bounded (12 slots for 8 capture workers) so
// 4,000-frame cold theme switches NEVER flood Rust's blocking pool or bury newly-visible
// priority frames behind thousands of off-screen jobs.
const MAX_INFLIGHT_CAPTURES = 12;
const MAX_SYNC_DISPATCH_PER_DRAIN = 64;
const TIMEOUT_SYNC_COOLDOWN_MS = 1_000;
const READY_FLUSH_DELAY_MS = 80;
const priorityCaptures = new Map<string, SnapshotCapture>();
const pendingCaptures = new Map<string, SnapshotCapture>();
const pendingReadyBySlug = new Map<string, { keys: Set<string>; tiled: Set<string>; timer?: ReturnType<typeof setTimeout> }>();
const lastTimeoutSyncBySlug = new Map<string, number>();
let captureTimer: number | undefined;
let cameraIdleAt = 0;

/** Drop queued opposite-theme captures immediately when the user switches Light <-> Dark. */
export function prunePendingCapturesForOtherThemes(slug: string, activeTheme: string): void {
  if (activeTheme !== "light" && activeTheme !== "dark") return;
  for (const queue of [priorityCaptures, pendingCaptures]) {
    for (const [id, task] of queue) {
      if (task.slug === slug && task.theme !== activeTheme) {
        queue.delete(id);
      }
    }
  }
}

function scheduleDrainIfQueued(): void {
  if (priorityCaptures.size === 0 && pendingCaptures.size === 0) return;
  if (inFlightKeyWaits.size >= MAX_INFLIGHT_CAPTURES) return;
  captureTimer ??= setTimeout(drainSnapshotQueue, nextDrainDelayMs());
}

function syncSnapshotListThrottled(slug: string): string[] | null {
  const now = Date.now();
  const last = lastTimeoutSyncBySlug.get(slug) ?? 0;
  if (now - last < TIMEOUT_SYNC_COOLDOWN_MS) return null;
  lastTimeoutSyncBySlug.set(slug, now);
  return syncSnapshotList(slug);
}

function queueCapturedKeyFlush(slug: string, key: string, tiled: boolean): void {
  let bucket = pendingReadyBySlug.get(slug);
  if (!bucket) {
    bucket = { keys: new Set(), tiled: new Set() };
    pendingReadyBySlug.set(slug, bucket);
  }
  bucket.keys.add(key);
  if (tiled) bucket.tiled.add(key);
  if (bucket.timer !== undefined) return;
  const delay = inFlightKeyWaits.size <= 2 ? 0 : READY_FLUSH_DELAY_MS;
  bucket.timer = setTimeout(() => {
    const cur = pendingReadyBySlug.get(slug);
    pendingReadyBySlug.delete(slug);
    if (!cur) return;
    const keysArr = [...cur.keys];
    batch(() => {
      if (keysArr.length > 0) {
        addProjectSnapshotKeys(slug, keysArr);
        prefetchSnapshotKeys(slug, keysArr);
      }
      for (const tk of cur.tiled) {
        markSnapshotTilesReady(slug, tk);
      }
    });
  }, delay);
}

function nextDrainDelayMs(): number {
  const idleDelay = cameraIdleAt - Date.now();
  return idleDelay > 0 ? idleDelay : COLD_BATCH_DELAY_MS;
}

export function deferFrameSnapshotCaptures(): void {
  cameraIdleAt = Date.now() + GESTURE_DEFER_MS;
}

function pollForCapturedKeyFallback(
  slug: string,
  expectedKey: string,
  attempt: number,
  onMissing?: () => void,
  verifyComplete?: () => string,
): void {
  if (attempt >= FALLBACK_POLL_DELAYS_MS.length) {
    onMissing?.();
    return;
  }
  setTimeout(() => {
    const keys = syncSnapshotList(slug);
    if (keys.includes(expectedKey)) {
      if (!verifyComplete) {
        markSnapshotTilesReady(slug, expectedKey);
        return;
      }
      const verified = verifyComplete();
      if (verified) {
        markSnapshotTilesReady(slug, verified);
        prefetchSnapshotKeys(slug, [verified]);
        return;
      }
    }
    pollForCapturedKeyFallback(slug, expectedKey, attempt + 1, onMissing, verifyComplete);
  }, FALLBACK_POLL_DELAYS_MS[attempt]);
}

async function finishTiledCaptureWait(
  slug: string,
  expectedKey: string,
  tileCount: number,
  verifyComplete: () => string,
  onMissing?: () => void,
): Promise<void> {
  const verified = verifyComplete();
  if (verified) {
    queueCapturedKeyFlush(slug, verified, true);
    return;
  }
  if (platform.os !== "macos" || tileCount <= 0) return;
  const lastTileKey = `${expectedKey}-r${tileCount - 1}`;
  const tilesReady = await nativeSnapshotWaitReady(slug, lastTileKey, SNAPSHOT_WAIT_TIMEOUT_MS);
  if (tilesReady) {
    const verifiedAfterTiles = verifyComplete();
    if (verifiedAfterTiles) {
      queueCapturedKeyFlush(slug, verifiedAfterTiles, true);
      return;
    }
  }
  onMissing?.();
}

async function waitForCapturedKey(
  slug: string,
  expectedKey: string | null,
  tileCount: number,
  onMissing?: () => void,
  verifyComplete?: () => string,
): Promise<void> {
  if (!expectedKey) {
    onMissing?.();
    return;
  }
  const waitId = `${slug}\0${expectedKey}`;
  if (inFlightKeyWaits.has(waitId)) return;
  inFlightKeyWaits.add(waitId);
  try {
    const ready = await nativeSnapshotWaitReady(slug, expectedKey, SNAPSHOT_WAIT_TIMEOUT_MS);
    if (ready === null) {
      pollForCapturedKeyFallback(slug, expectedKey, 0, onMissing, verifyComplete);
      return;
    }
    if (!ready) {
      const keys = syncSnapshotListThrottled(slug);
      const present = keys
        ? keys.includes(expectedKey)
        : snapshotKeySetsByProject.get(slug)?.has(expectedKey) === true;
      if (!present) {
        onMissing?.();
        return;
      }
      if (!verifyComplete) {
        markSnapshotTilesReady(slug, expectedKey);
        return;
      }
    } else {
      queueCapturedKeyFlush(slug, expectedKey, !verifyComplete);
      if (!verifyComplete) {
        return;
      }
    }
    await finishTiledCaptureWait(slug, expectedKey, tileCount, verifyComplete, onMissing);
  } finally {
    inFlightKeyWaits.delete(waitId);
    scheduleDrainIfQueued();
  }
}

const raceCaptureRetries = new Map<string, number>();

function dispatchSnapshotCaptureTask(task: SnapshotCapture): boolean {
  if (task.kind === "race") {
    const checkRace = () =>
      nativeSnapshotCaptureRaceCandidate(
        task.slug,
        task.raceId,
        task.candidateId,
        task.file,
        task.theme,
        task.width,
        task.height,
        task.revision,
      );
    const key = checkRace();
    if (key) {
      raceCaptureRetries.delete(task.expectedKey);
      addProjectSnapshotKeys(task.slug, [key]);
      markSnapshotTilesReady(task.slug, key);
      prefetchSnapshotKeys(task.slug, [key]);
      return false;
    }
    const tileCount = needsSnapshotTiles(task.height) ? Math.ceil(task.height / SNAPSHOT_TILE_HEIGHT) : 0;
    void waitForCapturedKey(
      task.slug,
      task.expectedKey,
      tileCount,
      () => {
        const retries = raceCaptureRetries.get(task.expectedKey) ?? 0;
        if (retries >= 2) return;
        raceCaptureRetries.set(task.expectedKey, retries + 1);
        scheduleRaceSnapshotCapture(
          task.slug,
          task.raceId,
          task.candidateId,
          task.file,
          task.theme,
          task.width,
          task.height,
          task.revision,
        );
      },
      tileCount > 0 ? checkRace : undefined,
    );
    return true;
  }

  const { slug, frameId, revision, theme } = task;
  const frameMeta = untracked(() => {
    const frame = lookupProjectFrame(slug, frameId);
    return frame
      ? { key: snapshotKey(frameId, revision, theme, frame.width, frame.height), height: frame.height }
      : null;
  });
  const expectedKey = frameMeta?.key ?? null;
  const checkFrame = () => nativeSnapshotCaptureFrame(slug, frameId, revision, theme);
  const key = checkFrame();
  if (key) {
    addProjectSnapshotKeys(slug, [key]);
    markSnapshotTilesReady(slug, key);
    prefetchSnapshotKeys(slug, [key]);
    return false;
  }
  const height = frameMeta?.height ?? 0;
  const tileCount = needsSnapshotTiles(height) ? Math.ceil(height / SNAPSHOT_TILE_HEIGHT) : 0;
  void waitForCapturedKey(
    slug,
    expectedKey,
    tileCount,
    undefined,
    tileCount > 0 ? checkFrame : undefined,
  );
  return true;
}

function drainSnapshotQueue(): void {
  captureTimer = undefined;
  const idleDelay = cameraIdleAt - Date.now();
  if (idleDelay > 0) {
    captureTimer = setTimeout(drainSnapshotQueue, idleDelay);
    return;
  }

  // Drain bounded disk-cache hits and refill up to MAX_INFLIGHT_CAPTURES concurrent
  // native captures so Rust's blocking pool stays free and priority viewport frames jump
  // straight to the front of the queue on zoom/pan.
  let syncDispatched = 0;
  while (
    (priorityCaptures.size > 0 || pendingCaptures.size > 0) &&
    inFlightKeyWaits.size < MAX_INFLIGHT_CAPTURES
  ) {
    const queue = priorityCaptures.size > 0 ? priorityCaptures : pendingCaptures;
    const next = queue.entries().next();
    if (next.done) return;
    const [id, task] = next.value;
    queue.delete(id);

    let dispatchedAsync = false;
    try {
      dispatchedAsync = dispatchSnapshotCaptureTask(task);
    } catch {
    }

    if (!dispatchedAsync) {
      syncDispatched += 1;
      if (syncDispatched >= MAX_SYNC_DISPATCH_PER_DRAIN) {
        if (
          (priorityCaptures.size > 0 || pendingCaptures.size > 0) &&
          inFlightKeyWaits.size < MAX_INFLIGHT_CAPTURES
        ) {
          captureTimer ??= setTimeout(drainSnapshotQueue, FOLLOWUP_DRAIN_DELAY_MS);
        }
        return;
      }
    }
  }
}

export function scheduleFrameSnapshotCapture(
  slug: string,
  frameId: string,
  revision: string,
  theme: string,
  prioritize = false,
): void {
  if (theme !== "light" && theme !== "dark") return;
  const skip = untracked(() => {
    const frame = lookupProjectFrame(slug, frameId);
    if (!frame) return false;
    const key = snapshotKey(frameId, revision, theme, frame.width, frame.height);
    const cached = snapshotKeySetsByProject.get(slug)?.has(key) === true;
    if (!cached) return false;
    if (!needsSnapshotTiles(frame.height)) return true;
    return tiledKeysByProject.get(slug)?.has(key) === true;
  });
  if (skip) return;

  const entryKey = JSON.stringify([slug, frameId, theme]);
  const task: SnapshotCapture = { kind: "frame", slug, frameId, revision, theme };
  if (prioritize) {
    pendingCaptures.delete(entryKey);
    priorityCaptures.set(entryKey, task);
  } else {
    const existingPriority = priorityCaptures.get(entryKey);
    if (existingPriority) {
      if (existingPriority.kind === "frame" && existingPriority.revision !== revision) {
        priorityCaptures.set(entryKey, task);
      }
    } else {
      pendingCaptures.set(entryKey, task);
    }
  }
  scheduleDrainIfQueued();
}

export interface ViewportCamera {
  panX: number;
  panY: number;
  zoom: number;
  worldOriginX: number;
  worldOriginY: number;
  viewportW: number;
  viewportH: number;
}

export function isFrameInPaddedViewport(
  frame: Pick<DesignFrame, "x" | "y" | "width" | "height">,
  camera: ViewportCamera,
  paddingFactor = 0.65,
): boolean {
  const { panX, panY, zoom, worldOriginX, worldOriginY, viewportW, viewportH } = camera;
  if (viewportW <= 0 || viewportH <= 0) return true;

  const padX = viewportW * paddingFactor;
  const padY = viewportH * paddingFactor;
  const left = (frame.x - worldOriginX) * zoom + panX;
  const top = (frame.y - worldOriginY) * zoom + panY;
  return left <= viewportW + padX && left + frame.width * zoom >= -padX &&
    top <= viewportH + padY && top + frame.height * zoom >= -padY;
}
