import {
  colorScheme, computed, nativeComponent, platform, token, untracked,
  type NativeComponentRef,
} from "nsh";
import { nativeRendererMode, nativeResolveCacheRoot } from "../bridge/core";
import {
  copiedFramePresentations, currentPreviewRevision, framePreviewUrl, isDeviceChromeEnabled,
} from "../store";
import {
  resolveFrameSnapshotKeyFast, resolveRaceSnapshotKeyFast, snapshotEpochForProject,
  snapshotRevisionForPreview,
} from "../store/snapshots";
import type { DesignFrame } from "../types";
import { chromeOffsets } from "../ui/device-catalog";
import { RACE_CANDIDATE_GAP, type CanvasRaceLayout } from "./canvas-vector-stage";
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
  const snapshotKey = resolveFrameSnapshotKeyFast(slug, frame, rev, theme);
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

export function NativeCanvasSurface(props: {
  slug: string;
  hostTestId: string;
  camera: WorkspaceCamera;
  active: () => boolean;
  frames: () => DesignFrame[];
  raceLayouts: () => CanvasRaceLayout[];
  selectedFrameIdSet: () => ReadonlySet<string>;
  workingFrameIdSet: () => ReadonlySet<string>;
  draggedFrameIdSet: () => ReadonlySet<string>;
  draggedRaceId?: () => string | null;
  canvasRef?: (ref: NativeComponentRef) => void;
}) {
  const cacheRoot = resolveCacheRootOnce();

  const sceneJson = computed(() => {
    const frames = props.frames();
    const races = props.raceLayouts();
    const selected = props.selectedFrameIdSet();
    const working = props.workingFrameIdSet();
    const dragged = props.draggedFrameIdSet();
    const draggedRace = props.draggedRaceId?.() ?? null;
    const chrome = isDeviceChromeEnabled();
    const theme = colorScheme();
    void snapshotEpochForProject(props.slug);
    void currentPreviewRevision();
    const bezelBg = token("bezel");
    const bezelBorder = token("bezel-border");
    const windowBg = token("card");
    const windowBorder = theme === "dark" ? token("border") : token("hairline");

    const items: MetalSceneItem[] = [];
    for (let i = 0; i < frames.length; i += 1) {
      const f = frames[i];
      if (dragged.has(f.id)) continue;
      const copy = copiedFramePresentations.get(f);
      if (copy && !copy.presented()) continue;
      appendFrameMetalItems(
        items,
        props.slug,
        f,
        i * 2,
        chrome,
        theme,
        selected.has(f.id),
        working.has(f.id),
        bezelBg,
        bezelBorder,
        windowBg,
        windowBorder,
      );
    }
    appendRaceMetalItems(items, props.slug, races, theme, frames.length * 2 + 10, draggedRace);
    return JSON.stringify({
      slug: props.slug,
      cacheRoot,
      tileHeight: 720,
      frames: items,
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
