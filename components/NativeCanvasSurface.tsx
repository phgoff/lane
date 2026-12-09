import {
  colorScheme, computed, nativeComponent, platform, token, untracked,
  type NativeComponentRef,
} from "nsh";
import { nativeRendererMode, nativeResolveCacheRoot } from "../bridge/core";
import {
  copiedFramePresentations, currentPreviewRevision, framePreviewUrl, hasSelectedLayer,
  isDeviceChromeEnabled, modelsForHarness,
} from "../store";
import {
  frameSnapshotKeyFor, resolveFrameSnapshotKeyFast, resolveRaceSnapshotKeyFast,
  snapshotEpochForProject, snapshotRevisionForPreview,
} from "../store/snapshots";
import type { CanvasReference, DesignFrame } from "../types";
import { chromeOffsets } from "../ui/device-catalog";
import { FRAME_HEADER_HEIGHT } from "./canvas-frame-index";
import type { RectBox } from "./canvas-pointer";
import { RACE_CANDIDATE_GAP, type CanvasRaceLayout } from "./canvas-vector-stage";
import { formatCandidateDisplay, formatElapsedMs, isRaceBlinded, shortRacePrompt } from "./race-format";
import type { WorkspaceCamera } from "./workspace-camera";

interface LaneMetalCanvasProps {
  hostTestId: string;
  panX: number;
  panY: number;
  zoom: number;
  worldOriginX: number;
  worldOriginY: number;
  viewportWidth: number;
  viewportHeight: number;
  active: boolean;
  darkMode: boolean;
  canvasBg: string;
  cardBg: string;
  borderColor: string;
  accentColor: string;
  cacheRoot: string;
  slug: string;
  sceneJson: string;
  presentsWithTransaction?: boolean;
}

interface LaneMetalCanvasEvents {
  perfStats: Record<string, unknown>;
}

const LaneMetalCanvas = nativeComponent<LaneMetalCanvasProps, LaneMetalCanvasEvents>(
  "lane/canvas",
  {
    props: [
      "hostTestId",
      "panX",
      "panY",
      "zoom",
      "worldOriginX",
      "worldOriginY",
      "viewportWidth",
      "viewportHeight",
      "active",
      "darkMode",
      "canvasBg",
      "cardBg",
      "borderColor",
      "accentColor",
      "cacheRoot",
      "slug",
      "sceneJson",
      "presentsWithTransaction",
    ],
    events: ["perfStats"],
  },
);

let cachedCacheRoot: string | null = null;
function resolveCacheRootOnce(): string {
  if (cachedCacheRoot !== null) return cachedCacheRoot;
  try {
    cachedCacheRoot = nativeResolveCacheRoot() || "";
  } catch {
    cachedCacheRoot = "";
  }
  return cachedCacheRoot;
}

export function isMetalCanvasEnabled(isRustSource: boolean): boolean {
  if (!isRustSource || platform.os !== "macos") return false;
  try {
    return nativeRendererMode() !== "dom";
  } catch {
    return true;
  }
}

interface MetalSceneItem {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  snapshotKey: string;
  background?: string;
  border?: string;
  selected?: boolean;
  working?: boolean;
  isRace?: boolean;
  zOrder: number;
}

interface MetalLabelItem {
  id: string;
  text: string;
  badgeText?: string;
  secondaryText?: string;
  x: number;
  y: number;
  w: number;
  insetX: number;
  yOffset: number;
  topPad?: number;
  fadeStart?: number;
  fadeSpan?: number;
  trailingFadeStart?: number;
  trailingReserve?: number;
  accent: boolean;
  primaryBold?: boolean;
  secondarySmall?: boolean;
  forceOpaque?: boolean;
  textColor?: string;
  badgeColor?: string;
  secondaryColor?: string;
  dotColor?: string;
}

interface LabelPalette {
  fg: string;
  muted: string;
  accent: string;
  live: string;
  destructive: string;
}

function withHexAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(color.trim());
  if (!m) return color;
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, "0");
  return `#${m[1]}${a}`;
}

function raceSectionTag(rl: CanvasRaceLayout, totalRaceCount: number, anyRunning: boolean, doneCount: number): string {
  if (anyRunning) return `Race ${rl.roundNumber} · ${doneCount}/${rl.race.candidates.length}`;
  if (rl.rowIndex === 0 && totalRaceCount > 1) return `Race ${rl.roundNumber} · Latest`;
  return `Race ${rl.roundNumber}`;
}

function raceSectionDotColor(status: string, anyRunning: boolean, palette: LabelPalette): string {
  if (anyRunning) return palette.accent;
  if (status === "promoted") return palette.live;
  return palette.muted;
}

function raceCandidateTextColor(winner: boolean, failed: boolean, palette: LabelPalette): string {
  if (winner) return palette.accent;
  if (failed) return palette.destructive;
  return palette.fg;
}

function appendRaceMetalLabels(
  labels: MetalLabelItem[],
  races: readonly CanvasRaceLayout[],
  totalRaceCount: number,
  draggedRace: string | null,
  palette: LabelPalette,
): void {
  const softMuted = withHexAlpha(palette.muted, 0.68);
  for (const rl of races) {
    const race = rl.race;
    if (race.raceId === draggedRace) continue;
    const anyRunning = race.status === "running" || race.candidates.some((c) => c.status === "running");
    const doneCount = race.candidates.filter((c) => c.status === "completed" || c.status === "promoted").length;
    const tag = raceSectionTag(rl, totalRaceCount, anyRunning, doneCount);
    const prompt = shortRacePrompt(race.prompt);
    const blinded = isRaceBlinded(race);

    labels.push({
      id: `race-row:${race.raceId}`,
      text: tag,
      badgeText: blinded ? "Blind" : undefined,
      secondaryText: prompt || undefined,
      x: rl.sectionX,
      y: rl.sectionY,
      w: rl.sectionW,
      insetX: 14,
      yOffset: 30,
      topPad: 3.5,
      fadeStart: 36,
      fadeSpan: 32,
      trailingFadeStart: 150,
      trailingReserve: 116,
      accent: false,
      primaryBold: true,
      textColor: palette.fg,
      badgeColor: palette.fg,
      secondaryColor: palette.muted,
      dotColor: raceSectionDotColor(race.status, anyRunning, palette),
    });

    race.candidates.forEach((cand, idx) => {
      const cx = rl.startX + idx * (rl.candW + RACE_CANDIDATE_GAP);
      const running = cand.status === "running";
      const failed = cand.status === "failed";
      const winner = race.status === "promoted" && race.winnerCandidateId === cand.candidateId;
      const display = formatCandidateDisplay(race, cand, idx, modelsForHarness(cand.harness));
      const elapsed = formatElapsedMs(cand.elapsedMs);
      const metaParts = [!display.blinded ? display.effort : null, elapsed].filter(
        (part): part is string => Boolean(part),
      );

      labels.push({
        id: `race-cand:${race.raceId}:${cand.candidateId}`,
        text: display.primary,
        badgeText: winner ? "Active" : undefined,
        secondaryText: metaParts.length > 0 ? metaParts.join("  ") : undefined,
        x: cx,
        y: rl.rowY,
        w: rl.candW,
        insetX: (display.blinded ? 24 : 20) + (running ? 20 : 0),
        yOffset: 28,
        topPad: 3.5,
        fadeStart: 72,
        fadeSpan: 28,
        trailingFadeStart: 128,
        trailingReserve: 58,
        accent: winner,
        primaryBold: winner,
        secondarySmall: true,
        forceOpaque: anyRunning,
        textColor: raceCandidateTextColor(winner, failed, palette),
        badgeColor: palette.live,
        secondaryColor: softMuted,
      });
    });
  }
}

function appendReferenceMetalLabels(
  labels: MetalLabelItem[],
  references: readonly CanvasReference[],
  referenceBounds: (ref: CanvasReference) => RectBox,
  draggedRefs: ReadonlySet<string>,
  mutedColor: string,
): void {
  for (const r of references) {
    if (draggedRefs.has(r.id)) continue;
    const b = referenceBounds(r);
    labels.push({
      id: `ref:${r.id}`,
      text: r.title,
      x: b.x,
      y: b.y,
      w: b.width,
      insetX: 2,
      yOffset: 24,
      topPad: 3.5,
      fadeStart: 28,
      fadeSpan: 24,
      trailingFadeStart: 108,
      trailingReserve: 96,
      accent: false,
      textColor: mutedColor,
    });
  }
}

function appendFrameMetalItems(
  out: MetalSceneItem[],
  slug: string,
  frame: DesignFrame,
  zBase: number,
  chrome: boolean,
  theme: string,
  selected: boolean,
  working: boolean,
  bezelBg: string,
  bezelBorder: string,
  windowBg: string,
  windowBorder: string,
): void {
  const off = chromeOffsets(frame, chrome);
  if (chrome && (off.padLeft > 0 || off.padTop > 0 || off.padRight > 0 || off.padBottom > 0)) {
    const isWin = off.kind === "window";
    out.push({
      id: `${frame.id}:bezel`,
      x: frame.x,
      y: frame.y,
      w: frame.width + off.padLeft + off.padRight,
      h: frame.height + off.padTop + off.padBottom,
      radius: off.outerRadius,
      snapshotKey: "",
      background: isWin ? windowBg : bezelBg,
      border: isWin ? windowBorder : bezelBorder,
      selected: selected && !working,
      working: false,
      zOrder: zBase,
    });
  }
  const preview = untracked(() => framePreviewUrl(slug, frame.file));
  const rev = preview ? snapshotRevisionForPreview(preview) : null;
  // Fall back to the deterministic expected snapshotKey on cold open / theme switch so Rust's
  // `invalidate_metal_key` wakes Metal in 8ms the instant files land on disk (zero JS poll wait).
  const cachedKey = resolveFrameSnapshotKeyFast(slug, frame, rev, theme);
  const snapshotKey = cachedKey || (rev ? frameSnapshotKeyFor(frame, rev, theme) : "");
  out.push({
    id: frame.id,
    x: frame.x + off.padLeft,
    y: frame.y + off.padTop,
    w: frame.width,
    h: frame.height,
    radius: chrome ? off.innerRadius : (frame.borderRadius ?? 2),
    snapshotKey,
    background: frame.background ?? undefined,
    selected: chrome ? false : (selected && !working),
    working: false,
    zOrder: zBase + 1,
  });
}

function appendRaceMetalItems(
  out: MetalSceneItem[],
  slug: string,
  layouts: readonly CanvasRaceLayout[],
  theme: string,
  startZ: number,
  draggedRaceId: string | null,
): void {
  let z = startZ;
  for (const layout of layouts) {
    if (layout.race.status === "running" || layout.race.raceId === draggedRaceId) continue;
    layout.race.candidates.forEach((cand, idx) => {
      if (cand.status === "running") return;
      const snapshotKey = resolveRaceSnapshotKeyFast(
        slug,
        layout.race.raceId,
        cand.candidateId,
        theme,
        layout.candW,
        layout.candH,
        cand.revision ?? 0,
      );
      if (!snapshotKey) return;
      out.push({
        id: `race:${layout.race.raceId}:${cand.candidateId}`,
        x: layout.startX + idx * (layout.candW + RACE_CANDIDATE_GAP),
        y: layout.rowY,
        w: layout.candW,
        h: layout.candH,
        radius: 8,
        snapshotKey,
        selected: layout.race.winnerCandidateId === cand.candidateId,
        isRace: true,
        zOrder: z++,
      });
    });
  }
}

function appendPageFrameMetalEntries(
  items: MetalSceneItem[],
  labels: MetalLabelItem[],
  opts: {
    slug: string;
    frames: readonly DesignFrame[];
    selected: ReadonlySet<string>;
    working: ReadonlySet<string>;
    dragged: ReadonlySet<string>;
    renamingId: string | null;
    busy: boolean;
    chrome: boolean;
    theme: string;
    bezelBg: string;
    bezelBorder: string;
    windowBg: string;
    windowBorder: string;
  },
): void {
  for (let i = 0; i < opts.frames.length; i += 1) {
    const f = opts.frames[i];
    if (opts.dragged.has(f.id)) continue;
    const copy = copiedFramePresentations.get(f);
    if (copy && !copy.presented()) continue;
    const isSel = opts.selected.has(f.id);
    const isWork = opts.working.has(f.id);
    appendFrameMetalItems(
      items,
      opts.slug,
      f,
      i * 2,
      opts.chrome,
      opts.theme,
      isSel,
      isWork,
      opts.bezelBg,
      opts.bezelBorder,
      opts.windowBg,
      opts.windowBorder,
    );
    if (opts.renamingId !== f.id) {
      const off = chromeOffsets(f, opts.chrome);
      labels.push({
        id: f.id,
        text: f.title,
        x: f.x,
        y: f.y,
        w: f.width + off.padLeft + off.padRight,
        insetX: opts.busy ? 18 : 2,
        yOffset: FRAME_HEADER_HEIGHT,
        accent: isWork || (isSel && !hasSelectedLayer(f.id)),
      });
    }
  }
}

export function NativeCanvasSurface(props: {
  slug: string;
  hostTestId: string;
  camera: WorkspaceCamera;
  active: () => boolean;
  frames: () => DesignFrame[];
  raceLayouts: () => CanvasRaceLayout[];
  totalRaceCount?: () => number;
  references?: () => CanvasReference[];
  referenceBounds?: (ref: CanvasReference) => RectBox;
  draggedRefIdSet?: () => ReadonlySet<string>;
  selectedFrameIdSet: () => ReadonlySet<string>;
  workingFrameIdSet: () => ReadonlySet<string>;
  draggedFrameIdSet: () => ReadonlySet<string>;
  draggedRaceId?: () => string | null;
  renamingFrameId?: () => string | null;
  isTurnBusy?: () => boolean;
  canvasRef?: (ref: NativeComponentRef) => void;
}) {
  const cacheRoot = resolveCacheRootOnce();

  const sceneJson = computed(() => {
    const frames = props.frames();
    const races = props.raceLayouts();
    const refs = props.references?.() ?? [];
    const draggedRefs = props.draggedRefIdSet?.() ?? new Set<string>();
    const draggedRace = props.draggedRaceId?.() ?? null;
    const chrome = isDeviceChromeEnabled();
    const theme = colorScheme();
    if (races.length > 0) void snapshotEpochForProject(props.slug);
    void currentPreviewRevision();
    const labelColor = token("muted-foreground");
    const labelAccentColor = token("accent");
    const labelPalette: LabelPalette = {
      fg: token("foreground"),
      muted: labelColor,
      accent: labelAccentColor,
      live: token("live"),
      destructive: token("destructive"),
    };

    const items: MetalSceneItem[] = [];
    const labels: MetalLabelItem[] = [];
    appendPageFrameMetalEntries(items, labels, {
      slug: props.slug,
      frames,
      selected: props.selectedFrameIdSet(),
      working: props.workingFrameIdSet(),
      dragged: props.draggedFrameIdSet(),
      renamingId: props.renamingFrameId?.() ?? null,
      busy: Boolean(props.isTurnBusy?.()),
      chrome,
      theme,
      bezelBg: token("bezel"),
      bezelBorder: token("bezel-border"),
      windowBg: token("card"),
      windowBorder: theme === "dark" ? token("border") : token("hairline"),
    });
    appendRaceMetalItems(items, props.slug, races, theme, frames.length * 2 + 10, draggedRace);
    appendRaceMetalLabels(labels, races, props.totalRaceCount?.() ?? races.length, draggedRace, labelPalette);
    if (refs.length > 0 && props.referenceBounds) {
      appendReferenceMetalLabels(labels, refs, props.referenceBounds, draggedRefs, labelColor);
    }
    return JSON.stringify({
      slug: props.slug,
      cacheRoot,
      tileHeight: 720,
      labelColor,
      labelAccentColor,
      frames: items,
      labels,
    });
  });

  return (
    <LaneMetalCanvas
      testID={`metal-canvas-${props.slug}`}
      hostTestId={props.hostTestId}
      class="w-full h-full pointer-events-none"
      panX={props.camera.panXAnim}
      panY={props.camera.panYAnim}
      zoom={props.camera.zoomAnim}
      worldOriginX={props.camera.worldOrigin().x}
      worldOriginY={props.camera.worldOrigin().y}
      viewportWidth={props.camera.viewportSize().width}
      viewportHeight={props.camera.viewportSize().height}
      active={props.active()}
      darkMode={colorScheme() === "dark"}
      canvasBg={token("canvas")}
      cardBg={token("card")}
      borderColor={token("border")}
      accentColor={token("accent")}
      cacheRoot={cacheRoot}
      slug={props.slug}
      sceneJson={sceneJson()}
    />
  );
}
