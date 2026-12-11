import { signal, type PinchEvent } from "nsh";
import { expect, open, test } from "nsh/test";
import { createCanvasFrameIndex, indexCanvasFrames } from "../components/canvas-frame-index";
import { canDirectDragPickedElement, createCanvasPointer } from "../components/canvas-pointer";
import { createCanvasVectorStage } from "../components/canvas-vector-stage";
import { PREVIEW_VIEWPORT_PRESETS, resolvePreviewStageFrame } from "../components/LivePreviewOverlay";
import {
  computeCanvasBounds,
  createWorkspaceCamera,
  effectiveLiveFrameLimit,
  selectLiveFrameIds,
  selectLiveRaceCandidateKeys,
  shouldUsePixelCrisp,
} from "../components/workspace-camera";
import {
  clearDismissedChatContext,
  currentZoom,
  dismissChatContextTarget,
  dismissChatContextTargets,
  isChatContextDismissed,
  MIN_ZOOM,
  resolveSelectionContext,
  selectedFrameIds,
  setSelectedFrameIds,
  stepZoom,
  syncZoomFromScroll,
} from "../store";
import { snapshotKeyFromUrl, snapshotTilesForBaseUrl } from "../store/snapshots";
import type { DesignFrame, PickedElement } from "../types";
import { formatSelectorLabel } from "../ui/activity-classifier";
import { computeFrameGuides, snapFrameCoordinates } from "../ui/device-catalog";
import { cloneStarterProject, CORE_MODULE_STUBS, DESKTOP_OPTS } from "./helpers";

function makePinchEvent(delta: number, pagePosition: { x: number; y: number }): PinchEvent {
  return {
    position: pagePosition,
    pagePosition,
    delta,
    phase: "move",
    modifiers: {
      control: false,
      alt: false,
      shift: false,
      platform: false,
      altGraph: false,
    },
  };
}

test("opens starter project, switches frames, and shows OKLCH Theme workbench with floating popover", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.waitFor("Starter iOS App");
  await app.waitFor("Recent projects");
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.press("text:Web page >> nth=0");
  expect(app.value("label:Frame title")).toBe("Web page");

  await app.press("role:button[Theme]");
  await app.waitFor("App Background");
  await app.waitFor("Controls & actions");
  await app.waitFor("Primary Action Fill");

  await app.press("role:button[Edit Accent]");
  await app.waitFor("Accent · --color-accent");
  await app.press("role:button[Close color picker]");
  expect(app.texts()).not.toContain("Derive OKLCH palette");
});

test("effectiveLiveFrameLimit, selectLiveRaceCandidateKeys, and selectLiveFrameIds keep unclicked giant frames on tiled GPU surfaces", () => {
  expect(effectiveLiveFrameLimit([{ width: 393, height: 852 }], 4)).toBe(4);
  expect(effectiveLiveFrameLimit([{ width: 1440, height: 900 }], 4)).toBe(2);
  expect(effectiveLiveFrameLimit([{ width: 1440, height: 4473 }], 4)).toBe(1);

  const overviewCamera = { panX: 0, panY: 0, zoom: 0.2, worldOriginX: 0, worldOriginY: 0, viewportW: 1200, viewportH: 800 };
  // Completed races (cached or uncached) mount 0 canvas WebViews unless explicitly focused; running stays live.
  const liveRaces = selectLiveRaceCandidateKeys(
    [
      { key: "r1:c1", running: false, hasThumbnail: true, x: 4000, y: 0, width: 1440, height: 4473 },
      { key: "r1:c2", running: false, hasThumbnail: false, x: 5600, y: 0, width: 1440, height: 4473 },
      { key: "r2:c1", running: false, hasThumbnail: false, x: 18000, y: 12000, width: 1440, height: 4473 },
      { key: "r3:c1", running: true, hasThumbnail: false, x: 18000, y: 20000, width: 1440, height: 4473 },
    ],
    overviewCamera,
    "r1:c1",
    2,
  );
  expect(liveRaces.has("r1:c1")).toBe(true);
  expect(liveRaces.has("r1:c2")).toBe(false);
  expect(liveRaces.has("r2:c1")).toBe(false);
  expect(liveRaces.has("r3:c1")).toBe(true);
  expect(liveRaces.size).toBe(2);

  // Non-giant visible race contenders stay live side-by-side simultaneously even when clicking one candidate.
  const mobileRaceCamera = { panX: 0, panY: 0, zoom: 0.75, worldOriginX: 0, worldOriginY: 0, viewportW: 1200, viewportH: 800 };
  const sideBySide = selectLiveRaceCandidateKeys(
    [
      { key: "race-1:cand-1", running: false, hasThumbnail: false, x: 100, y: 100, width: 393, height: 852 },
      { key: "race-1:cand-2", running: false, hasThumbnail: false, x: 560, y: 100, width: 393, height: 852 },
    ],
    mobileRaceCamera,
    "race-1:cand-1",
    2,
  );
  expect(sideBySide.has("race-1:cand-1")).toBe(true);
  expect(sideBySide.has("race-1:cand-2")).toBe(true);

  // Giant frames mount 0 live WebViews at overview zoom (< 0.22) or when nothing is selected at close-up zoom.
  const giantFrames = [
    { id: "landing-home", x: 0, y: 0, width: 1440, height: 4473 },
    { id: "landing-home-copy", x: 1600, y: 0, width: 1440, height: 4473 },
  ];
  const overviewLive = selectLiveFrameIds(
    giantFrames,
    overviewCamera,
    new Set(["landing-home"]),
    new Set(),
    1,
    { hasCachedThumbnail: () => true, allowOverviewDemote: true },
  );
  expect([...overviewLive]).toEqual([]);

  const closeUpCamera = { ...overviewCamera, zoom: 0.6 };
  const closeUpUnselected = selectLiveFrameIds(
    giantFrames,
    closeUpCamera,
    new Set(),
    new Set(),
    1,
    { hasCachedThumbnail: () => true, allowOverviewDemote: true },
  );
  expect([...closeUpUnselected]).toEqual([]);

  const closeUpSelected = selectLiveFrameIds(
    giantFrames,
    closeUpCamera,
    new Set(["landing-home"]),
    new Set(),
    1,
    { hasCachedThumbnail: () => true, allowOverviewDemote: true },
  );
  expect([...closeUpSelected]).toEqual(["landing-home"]);

  // Unclicked giant frames stay on native 2x Retina PNG strips in canvas-world (0 heavy 1440x4473
  // WKWebViews mounted); high-zoom vector crispness is handled by the viewport-sized VectorStage.
  const zoomedInCamera = { ...overviewCamera, zoom: 2.0 };
  const zoomedUnselected = selectLiveFrameIds(
    giantFrames,
    zoomedInCamera,
    new Set(),
    new Set(),
    1,
    { hasCachedThumbnail: () => true, allowOverviewDemote: true },
  );
  expect([...zoomedUnselected]).toEqual([]);
  expect(shouldUsePixelCrisp(1.0, false)).toBe(false);
  expect(shouldUsePixelCrisp(2.9, false)).toBe(false);
  expect(shouldUsePixelCrisp(3.0, false)).toBe(true);
  expect(shouldUsePixelCrisp(2.7, true)).toBe(true);
  expect(shouldUsePixelCrisp(2.5, true)).toBe(false);

  // Tall frames slice into 720pt vertical native 2x Retina PNG strips (-r0.png..).
  const baseUrl = "http://127.0.0.1:4123/design-thumbs/demo/wk-home-rev1-light-1440x4473.png";
  expect(snapshotKeyFromUrl(baseUrl)).toBe("wk-home-rev1-light-1440x4473");
  const tiles = snapshotTilesForBaseUrl(baseUrl, 4473);
  expect(tiles.map((t) => [t.index, t.y, t.height])).toEqual([
    [0, 0, 720],
    [1, 720, 720],
    [2, 1440, 720],
    [3, 2160, 720],
    [4, 2880, 720],
    [5, 3600, 720],
    [6, 4320, 153],
  ]);
  expect(tiles[0]?.url).toBe("http://127.0.0.1:4123/design-thumbs/demo/wk-home-rev1-light-1440x4473-r0.png");
  // Short desktop frames (900pt) now also receive 2x Retina vertical strips (eliminating the height <= 1600 blur cliff).
  expect(snapshotTilesForBaseUrl(baseUrl, 900).map((t) => [t.index, t.y, t.height])).toEqual([
    [0, 0, 720],
    [1, 720, 180],
  ]);
  expect(snapshotTilesForBaseUrl(baseUrl, 0)).toEqual([]);

  // liveZoom must track zoom immediately during gestures (before settle) so frame titles and
  // working indicators never overflow their frame width, while pure pans leave liveZoom untouched.
  const bounds = computeCanvasBounds([], [], []);
  const cam = createWorkspaceCamera(() => "demo:page-1", () => bounds, () => true);
  cam.handleSetZoom(1.0);
  expect(cam.liveZoom()).toBe(1.0);
  const startZoom = cam.liveZoom();
  cam.panBy(-120, -80);
  expect(cam.liveZoom()).toBe(startZoom);
  cam.onViewportPinch(makePinchEvent(-0.25, { x: 400, y: 300 }));
  expect(Math.abs(cam.liveZoom() - cam.zoom) < 1e-4).toBe(true);
  expect(cam.liveZoom()).toBeLessThan(startZoom);

  // Mid-zoom pinching across 28%..96% must NEVER fire liveTileCamera (avoiding mid-zoom PNG tile
  // mount/unmount storms) while still pre-warming vectorStageCamera at 65% and 96%.
  cam.handleSetZoom(0.15);
  const settledTileZoom = cam.liveTileCamera().zoom;
  for (let i = 0; i < 12; i++) {
    cam.onViewportPinch(makePinchEvent(0.18, { x: 520, y: 360 }));
  }
  expect(cam.zoom).toBeGreaterThan(1.0);
  expect(cam.liveTileCamera().zoom).toBe(settledTileZoom);
  expect(cam.vectorStageCamera().zoom).toBeGreaterThanOrEqual(0.96);
});

test("live canvas previews keep selected and working frames while bounding neighbours", () => {
  const frames = [
    { id: "near", x: 0, y: 0, width: 200, height: 200 },
    { id: "near-2", x: 240, y: 0, width: 200, height: 200 },
    { id: "far", x: 2400, y: 0, width: 200, height: 200 },
  ];
  const ids = selectLiveFrameIds(
    frames,
    { panX: 0, panY: 0, zoom: 1, worldOriginX: 0, worldOriginY: 0, viewportW: 800, viewportH: 600 },
    new Set(["far"]),
    new Set(),
    2,
  );
  expect([...ids]).toEqual(["far", "near-2"]);

  // Multi-selecting or pasting a whole row of cached frames must never explode past the live cap.
  const rowFrames = Array.from({ length: 27 }, (_, i) => ({
    id: `f-${i}`,
    x: (i % 7) * 440,
    y: Math.floor(i / 7) * 920,
    width: 390,
    height: 844,
  }));
  const pastedRow = new Set(rowFrames.slice(20).map((frame) => frame.id));
  const cachedIds = selectLiveFrameIds(
    rowFrames,
    { panX: 40, panY: 40, zoom: 0.1, worldOriginX: -120, worldOriginY: -120, viewportW: 1200, viewportH: 800 },
    pastedRow,
    new Set(),
    4,
    {
      previousLiveIds: new Set(["f-0"]),
      hasCachedThumbnail: () => true,
    },
  );
  expect([...cachedIds]).toEqual(["f-0"]);
});

test("canvas virtualization preserves overlapping targets, document order and offscreen selections", () => {
  const frames = Array.from({ length: 100 }, (_, index) => ({
    id: `frame-${index}`, x: index < 50 ? -40 : 5000, y: -20, width: 100, height: 100,
  }));
  const view = { panX: 10, panY: 15, zoom: 2, worldOriginX: -20, worldOriginY: -30, viewportW: 400, viewportH: 300 };
  const query = indexCanvasFrames(frames, (frame) => frame);
  const ids = query(view, new Set(["frame-99"])).map((frame) => frame.id);
  expect(ids).toEqual([...frames.slice(0, 50), frames[99]].map((frame) => frame.id));
  expect(query({ ...view, panX: -10000 }, new Set())).toEqual(frames.slice(50));
});

test("canvas frame index updates changed records without rebuilding on camera queries", () => {
  const frames = [
    { id: "first", x: 0, y: 0, width: 100, height: 100 },
    { id: "second", x: 2400, y: 0, width: 100, height: 100 },
  ];
  let sizeCalls = 0;
  const index = createCanvasFrameIndex(frames, (frame) => {
    sizeCalls += 1;
    return frame;
  });
  const view = { panX: 0, panY: 0, zoom: 1, worldOriginX: 0, worldOriginY: 0, viewportW: 400, viewportH: 300 };
  expect(index(view, new Set()).map((frame) => frame.id)).toEqual(["first"]);
  expect(index({ ...view, panX: -2200 }, new Set()).map((frame) => frame.id)).toEqual(["second"]);
  expect(sizeCalls).toBe(frames.length);

  const moved = [frames[0], { ...frames[1], x: 120 }];
  index.update(moved, (frame) => {
    sizeCalls += 1;
    return frame;
  });
  expect(index(view, new Set()).map((frame) => frame.id)).toEqual(["first", "second"]);
  expect(sizeCalls).toBe(frames.length + 1);
});

test("a short zoom round trip keeps nearby frame shells available throughout", () => {
  const frames = [
    { id: "center", x: 40, y: 40, width: 20, height: 20 },
    { id: "nearby", x: 150, y: 40, width: 20, height: 20 },
    { id: "distant", x: 800, y: 40, width: 20, height: 20 },
  ];
  const query = indexCanvasFrames(frames, frame => frame);
  const view = { panX: 0, panY: 0, zoom: 1, worldOriginX: 0, worldOriginY: 0, viewportW: 100, viewportH: 100 };
  expect(query(view, new Set())).toEqual(frames.slice(0, 2));
  expect(query({ ...view, zoom: 1.5, panX: -25, panY: -25 }, new Set())).toEqual(frames.slice(0, 2));
  expect(query({ ...view, panX: -800 }, new Set())).toEqual([frames[2]]);
});

test("canvas virtualization includes distant origins, device chrome and headers at viewport edges", () => {
  const frames = [
    { id: "wide", x: -5000, y: 0, width: 5200, height: 100 },
    { id: "outside", x: -3000, y: 0, width: 100, height: 100 },
    { id: "chrome", x: -100, y: 0, width: 20, height: 20 },
    { id: "header", x: 0, y: 180, width: 100, height: 20 },
    { id: "below", x: 0, y: 200, width: 100, height: 20 },
  ];
  const view = { panX: 0, panY: 0, zoom: 1, worldOriginX: 0, worldOriginY: 0, viewportW: 100, viewportH: 100 };
  const query = indexCanvasFrames(frames, (frame) => ({ width: frame.width + 20, height: frame.height }));
  expect(query(view, new Set()).map((frame) => frame.id)).toEqual(["wide", "chrome", "header"]);
  expect(query({ ...view, viewportW: 0 }, new Set(["below"]))).toEqual([frames[4]]);
});

test("creates a new project and verifies Frame title via accessibility label", async () => {
  const app = await open("../App.tsx", { ...DESKTOP_OPTS, platform: "web" });
  await app.press("role:button[New project]");
  await app.type("label:Project name", "Music Lab");
  await app.press("role:button[Create]");
  await app.waitFor("Music Lab");
  expect(app.shows("No selection")).toBe(true);
  await app.press("text:Screen 1 >> nth=0");
  expect(app.value("label:Frame title")).toBe("Screen 1");
});

test("Escape dismisses Export and preserves the selected frame", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.press("id:transfer-toolbar");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:export-html-dialog");
  await app.waitFor("id:export-frame-list");
  expect(app.shows("id:export-frame-ios-home")).toBe(true);
  await app.keyboard.press("Escape");
  expect(app.shows("id:export-html-dialog")).toBe(false);
  expect(app.value("label:Frame title")).toBe("iOS home");
});

test("Export HTML dialog lists frames, lets users toggle frames, and exports exact checked IDs", async () => {
  const exported: Array<{ slug: string; frameIds: string[]; start: string; destPath: string | null }> = [];
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      ...DESKTOP_OPTS.modules,
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.exportHtml": (slug: string, frameIds: string[], start: string, destPath: string | null) => {
          exported.push({ slug, frameIds, start, destPath });
          return { path: destPath ?? "/tmp/out.html", warnings: [] };
        },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.press("id:transfer-toolbar");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:export-frame-list");
  expect(app.shows("id:export-frame-ios-home")).toBe(true);
  expect(app.shows("id:export-frame-web-page")).toBe(true);
  expect(app.value("id:export-html-path-input")).toContain("-ios-home.html");

  // Toggle second frame on -> updates destination to -prototype.html and exports both checked frames.
  await app.press("id:export-frame-web-page");
  expect(app.value("id:export-html-path-input")).toContain("-prototype.html");
  await app.press("id:confirm-export-html");
  await app.waitUntil(() => exported.length === 1);
  expect(exported[0]?.frameIds).toEqual(["ios-home", "web-page"]);
  expect(exported[0]?.start).toBe("ios-home");
});

test("project storage keeps a failed macOS create in the launcher", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("role:button[New project]");
  await app.type("label:Project name", "Unavailable disk");
  await app.press("role:button[Create]");
  expect(app.shows("label:Project name")).toBe(true);
  expect(app.texts()).toContain("Create blocked: No project returned by native storage.");
});

test("project storage keeps a failed disk duplicate out of the project list", async () => {
  const entry = { slug: "disk-project", project: { name: "Disk project", pages: [], frames: [] }, projectDir: "/tmp/disk-project" };
  const app = await open("../App.tsx", { ...DESKTOP_OPTS, modules: { "lane/core": {
    ...CORE_MODULE_STUBS,
    "DesignCore.listProjects": [entry],
    "DesignCore.duplicateProjectOnDisk": null,
  } } });
  await app.press("id:project-actions-disk-project");
  await app.press("text:Duplicate");
  expect(app.texts()).toContain("Duplicate blocked: No project returned by native storage.");
  expect(app.shows("id:launcher-project-row-disk-project-copy")).toBe(false);
});

test("project storage preserves both same-name projects in a browser session", async () => {
  const app = await open("../App.tsx", { ...DESKTOP_OPTS, platform: "web" });
  for (let index = 0; index < 2; index++) {
    await app.press("role:button[New project]");
    await app.type("label:Project name", "Music Lab");
    await app.press("role:button[Create]");
    await app.waitFor("id:canvas-viewport");
    await app.press("role:button[Projects]");
  }
  expect(app.shows("id:launcher-project-row-music-lab")).toBe(true);
  expect(app.shows("id:launcher-project-row-music-lab-2")).toBe(true);
});

test("coalesces rapid edits and undoes back to previous checkpoint", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.clear("label:Frame title");
  await app.type("label:Frame title", "Checkout Cart");
  expect(app.value("label:Frame title")).toBe("Checkout Cart");
  await app.press("role:button[Undo]");
  expect(app.value("label:Frame title")).toBe("iOS home");
});

test("opening and reopening the canvas leave every frame unselected", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("id:frame-header-ios-home");
  expect(app.shows("Select a frame or element to inspect.")).toBe(true);
  expect(app.shows("id:frame-selection-ring-ios-home")).toBe(false);
  await app.press("id:frame-header-web-page");
  expect(app.value("label:Frame title")).toBe("Web page");
  await app.press("role:button[Projects]");
  await app.press("id:launcher-project-row-starter-ios-app >> role:button[Starter iOS App]");
  expect(app.shows("Select a frame or element to inspect.")).toBe(true);
  expect(app.shows("id:frame-selection-ring-web-page")).toBe(false);
});

test("opened project tabs switch workspaces directly and remember each project's page", async () => {
  const app = await open("../App.tsx", { ...DESKTOP_OPTS, platform: "web" });
  const firstTab = "id:project-tab-starter-ios-app";
  const secondTab = "id:project-tab-second-studio";
  expect(app.shows(firstTab)).toBe(false);

  await app.press("Starter iOS App");
  await app.waitFor(firstTab, { timeout: 700 });
  await app.press("id:page-menu-trigger");
  await app.press("id:page-menu-popover >> text:System");
  await app.waitFor("id:page-menu-trigger >> text:System");
  await app.press("role:button[Projects]");

  await app.press("role:button[New project]");
  await app.type("label:Project name", "Second Studio");
  await app.press("role:button[Create]");
  await app.waitFor(secondTab);
  await app.waitFor("id:layer-tree-frame-screen-1");
  await app.press("id:page-menu-trigger");
  expect(app.shows("id:page-menu-popover >> text:Page 1")).toBe(true);
  expect(app.shows("id:page-menu-popover >> text:System")).toBe(false);
  await app.press("id:page-menu-trigger");

  await app.press(firstTab);
  await app.waitFor("id:page-menu-trigger >> text:System");
  expect(app.shows("id:layer-tree-frame-screen-1")).toBe(false);
  await app.press("id:page-menu-trigger");
  await app.press("role:button[Page options for System]");
  await app.waitFor("text:Delete");
  await app.press("text:Delete");
  await app.waitFor("id:page-menu-trigger >> text:Page 1");
  await app.press(secondTab);
  await app.waitFor("id:layer-tree-frame-screen-1");
  await app.press("role:button[Projects]");
  await app.waitFor("id:launcher-project-row-second-studio");
  expect(app.shows(firstTab)).toBe(true);
  expect(app.shows(secondTab)).toBe(true);
  expect(app.count(firstTab)).toBe(1);
  expect(app.count(secondTab)).toBe(1);
});

test("routine frame copy, paste, duplicate, and undo stay silent", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.keyboard.press("mod+c");
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.keyboard.press("mod+v");
  await app.waitFor("iOS home copy");
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.press("role:button[Frame actions for iOS home copy]");
  await app.press("role:button[Duplicate]");
  await app.waitFor("iOS home copy copy");
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.press("role:button[Undo]");
  expect(app.shows("id:frame-header-ios-home-copy-copy")).toBe(false);
  expect(app.shows("id:workspace-toast")).toBe(false);
});

test("adds, duplicates, hides, and deletes frames via Frame CRUD controls", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");

  await app.press("role:button[Add frame]");
  await app.press("text:iPhone 18 Pro >> nth=0");
  await app.waitFor("iPhone 18 Pro");
  expect(app.value("label:Frame title")).toBe("iPhone 18 Pro");

  await app.press("role:button[Frame actions for iPhone 18 Pro]");
  await app.press("role:button[Duplicate]");
  await app.waitFor("iPhone 18 Pro copy");
  expect(app.value("label:Frame title")).toBe("iPhone 18 Pro copy");

  await app.press("role:button[Frame actions for iPhone 18 Pro copy]");
  await app.press("role:button[Delete frame]");
  expect(app.value("label:Frame title")).not.toBe("iPhone 18 Pro copy");
});

test("canvas shortcuts zoom after the backdrop takes focus", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.press("id:canvas-backdrop", { position: { x: 8, y: 8 } });
  await app.keyboard.press("mod+0");
  await app.waitFor("100%");
  await app.keyboard.press("plus");
  await app.waitFor("110%");
  await app.keyboard.press("mod+plus");
  await app.waitFor("120%");
  await app.keyboard.press("mod+minus");
  await app.waitFor("110%");
});

test("the project launcher opens a workspace and can return from Live Preview", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.waitFor("Starter iOS App");
  expect(app.texts()).toContain("Recent projects");
  expect(app.texts().some((text) => text.startsWith("3 frames · updated "))).toBe(true);
  expect(app.shows("label:Filter projects…")).toBe(false);

  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  expect(app.shows("id:live-preview-stage-cached")).toBe(true);
  expect(app.texts()).not.toContain("Live preview");

  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("Live preview");
  await app.press("role:button[Exit preview]");
  expect(app.shows("id:live-preview-stage")).toBe(false);
  expect(app.shows("id:live-preview-stage-cached")).toBe(true);

  await app.press("role:button[Projects]");
  await app.waitFor("Recent projects");
  await app.press("id:launcher-project-row-starter-ios-app >> role:button[Starter iOS App]");
  await app.waitFor("iOS home");
});

test("Back in flow restores the page and frame after a cross-page link", async () => {
  const app = await open("../e2e/headless-frame-bridge.ts", { ...DESKTOP_OPTS, host: {} });
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.keyboard.press("mod+c");
  await app.press("id:page-menu-trigger");
  await app.press("id:add-page-btn");
  await app.keyboard.press("mod+v");
  await app.waitFor("text:iOS home copy >> nth=0");
  await app.press("id:page-menu-trigger");
  await app.press("id:page-menu-popover >> text:Page 1");
  await app.press("id:tool-play");
  await app.host.send("frame-message", JSON.stringify({ type: "design:navigate", target: "ios-home-copy" }));
  await app.waitFor("role:button[Select preview screen] >> text:iOS home copy");
  await app.press("role:button[Back in flow]");
  expect(app.shows("role:button[Select preview screen] >> text:iOS home")).toBe(true);
  expect(app.shows("role:button[Back in flow]")).toBe(false);
  await app.press("role:button[Exit preview]");
  expect(app.shows("id:frame-header-web-page")).toBe(true);
});

test("live preview switches screens from a dropdown and keeps the selection on reopen", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.press("id:tool-play");
  await app.press("role:button[Select preview screen]");
  await app.waitFor("role:button[Preview Web page]");
  await app.press("role:button[Preview Web page]");
  expect(app.shows("role:button[Preview Web page]")).toBe(false);
  expect(app.shows("role:button[Select preview screen] >> text:Web page")).toBe(true);
  await app.press("role:button[Exit preview]");
  await app.press("id:tool-play");
  expect(app.shows("role:button[Select preview screen] >> text:Web page")).toBe(true);
});

test("moving a frame beyond the left bound keeps its neighbour stationary", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  const headerX = (id: string) => {
    const rect = app.layout(`id:frame-header-${id}`);
    if (!rect) throw new Error(`Missing header for ${id}`);
    return rect.x;
  };
  const before = headerX("ios-home");
  const neighbour = headerX("web-page");
  for (let i = 0; i < 14; i++) await app.keyboard.press("shift+left");
  expect(headerX("web-page")).toBe(neighbour);
  expect(headerX("ios-home")).toBeLessThan(before);
});

test("supports zooming down to 1%, zero phantom distance guides across empty space, and magnetic position snapping", () => {
  expect(MIN_ZOOM).toBe(0.01);
  syncZoomFromScroll(0.01);
  expect(currentZoom()).toBe(1);
  const steppedUp = stepZoom(1);
  expect(steppedUp).toBeGreaterThan(0.01);
  syncZoomFromScroll(0.05);
  const steppedDown = stepZoom(-20);
  expect(steppedDown).toBeGreaterThanOrEqual(0.01);

  const a = {
    id: "a",
    title: "A",
    page: "page-1",
    file: "pages/a.html",
    device: "ios" as const,
    profile: "iphone-15",
    width: 393,
    height: 852,
    x: 0,
    y: 0,
    round: 1,
    status: "draft" as const,
    references: [] as string[],
    adopted: [] as string[],
  };
  const diagonalFar = {
    ...a,
    id: "diag",
    x: 1000,
    y: 2000,
  };
  const guidesEmptySpace = computeFrameGuides(a, a.x, a.y, [diagonalFar]);
  expect(guidesEmptySpace.length).toBe(0);

  const alignedNeighbor = {
    ...a,
    id: "b",
    x: 453,
    y: 3,
  };
  const snapped = snapFrameCoordinates(a, 0, 0, [alignedNeighbor]);
  expect(snapped.y).toBe(3);
  const guidesAligned = computeFrameGuides(a, snapped.x, snapped.y, [
    alignedNeighbor,
  ]);
  expect(guidesAligned.some((g) => g.kind === "distance" && g.label === "60")).toBe(
    true,
  );
  expect(guidesAligned.some((g) => g.kind === "align" && g.axis === "x")).toBe(
    true,
  );

  const spacingNeighbor = { ...a, id: "spacing", x: 0, y: 0 };
  const spacingSnap = snapFrameCoordinates(a, 393 + 80 - 5, 0, [spacingNeighbor]);
  expect(spacingSnap.x).toBe(473);
});

test("Launcher pins Recent projects in its own scroll container and supports Rename, Duplicate, and Archive without hard delete", async () => {
  const duplicated = cloneStarterProject();
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.duplicateProjectOnDisk": {
          slug: "studio-starter-copy",
          projectDir: "/tmp/lane-test/projects/studio-starter-copy",
          project: {
            ...duplicated.project,
            name: "Studio Starter Copy",
          },
        },
      },
    },
  });
  await app.waitFor("id:launcher-recent-scroll");
  await app.press("id:project-actions-starter-ios-app");
  expect(app.texts()).toContain("Rename…");
  expect(app.texts()).toContain("Duplicate");
  expect(app.texts()).toContain("Archive");
  expect(app.texts()).not.toContain("Delete");

  await app.press("text:Rename…");
  await app.waitFor("Rename project");
  await app.clear("label:Project name");
  await app.type("label:Project name", "Studio Starter");
  await app.press("role:button[Save name]");
  await app.waitFor("Studio Starter");

  await app.press("id:project-actions-starter-ios-app");
  await app.press("text:Duplicate");
  await app.waitFor("Studio Starter Copy");

  await app.press("id:project-actions-starter-ios-app");
  await app.press("text:Archive");
  await app.waitFor("id:launcher-archive-toggle");
  expect(app.texts()).toContain("Archived (1)");
  await app.press("id:launcher-archive-toggle");
  await app.waitFor("Studio Starter");
  await app.press("id:project-actions-starter-ios-app");
  await app.press("text:Unarchive");
  await app.waitFor("Recent projects");
  await app.waitFor("Studio Starter");
});

test("Live Preview renders real DeviceChromeShell for mobile frames when device chrome is enabled", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");

  // Chrome disabled by default: cached preview must not render live-preview chrome
  expect(app.shows("id:live-preview-phone-status-bar-ios-home")).toBe(false);

  // Enter Live Preview and enable device chrome
  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.press("id:live-preview-stage >> role:button[Toggle device chrome]");

  // Phone frame shows real iOS 18 status bar (9:41), centered Dynamic Island, and bezel border
  await app.waitFor("id:live-preview-phone-status-bar-ios-home");
  expect(app.shows("id:live-preview-phone-status-bar-ios-home >> text:9:41")).toBe(true);
  expect(app.shows("id:live-preview-phone-camera-ios-home")).toBe(true);
  expect(app.shows("id:live-preview-frame-border-overlay-ios-home")).toBe(true);
  const statusBar = app.layout("id:live-preview-phone-status-bar-ios-home");
  const camera = app.layout("id:live-preview-phone-camera-ios-home");
  expect(statusBar).not.toBeNull();
  expect(camera).not.toBeNull();
  if (statusBar && camera) {
    const centerDelta = Math.abs(
      camera.x + camera.width / 2 - (statusBar.x + statusBar.width / 2),
    );
    expect(centerDelta).toBeLessThanOrEqual(1.5);
  }

  // Toggling device chrome off hides the phone status bar and camera cutout while keeping preview active
  await app.press("id:live-preview-stage >> role:button[Toggle device chrome]");
  expect(app.shows("id:live-preview-phone-status-bar-ios-home")).toBe(false);
  expect(app.shows("id:live-preview-phone-camera-ios-home")).toBe(false);

  // Re-enabling chrome and exiting Live Preview hides live-preview chrome so cached overlay stays clean
  await app.press("id:live-preview-stage >> role:button[Toggle device chrome]");
  await app.waitFor("id:live-preview-phone-status-bar-ios-home");
  await app.press("role:button[Exit preview]");
  expect(app.shows("id:live-preview-stage")).toBe(false);
  expect(app.shows("id:live-preview-phone-status-bar-ios-home")).toBe(false);
});

test("Live Preview supports zoom controls, presets, and Fit to screen", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");

  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("id:preview-zoom-controls");

  // Open zoom preset menu and pick 150%
  await app.press("id:preview-zoom-menu");
  await app.waitFor("id:preview-zoom-preset-150");
  await app.press("id:preview-zoom-preset-150");
  await app.waitFor("id:preview-zoom-menu >> text:150%");

  // Zoom out steps down from 150% to 125%
  await app.press("id:preview-zoom-out");
  await app.waitFor("id:preview-zoom-menu >> text:125%");

  // Zoom in steps back up to 150%, enabling 2D panning
  await app.press("id:preview-zoom-in");
  await app.waitFor("id:preview-zoom-menu >> text:150%");

  // Pan tool toggles grab scrim when zoomed and drags the preview shell cleanly
  await app.press("id:preview-pan-toggle");
  await app.waitFor("id:live-preview-pan-scrim");
  const beforePan = app.layout("id:live-preview-device-shell");
  await app.drag("id:live-preview-pan-scrim", { x: 0, y: -120 });
  const afterPan = app.layout("id:live-preview-device-shell");
  expect(beforePan).not.toBeNull();
  expect(afterPan).not.toBeNull();
  if (beforePan && afterPan) {
    expect(afterPan.y).toBeLessThan(beforePan.y);
  }

  // Fit width and Fit to screen both work cleanly and reset pan
  await app.press("id:preview-zoom-menu");
  await app.press("id:preview-zoom-fit-width");
  await app.press("id:preview-zoom-menu");
  await app.press("id:preview-zoom-fit");
  expect(app.shows("id:live-preview-pan-scrim")).toBe(false);
  expect(app.shows("id:live-preview-stage")).toBe(true);
});

test("closing the main window or requesting quit exits immediately without a confirmation dialog and shuts down core", async () => {
  let shutdownCalls = 0;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.shutdown": () => { shutdownCalls += 1; },
      },
    },
  });
  await app.waitFor("Starter iOS App");

  // Requesting quit no longer opens a twice-quit confirmation modal.
  await app.quitRequest();
  expect(app.shows("id:quit-confirmation-dialog")).toBe(false);

  // Closing the main window quits immediately (quitMode: lastWindowClosed) and shuts down core.
  await app.window("main").pressClose();
  expect(app.shows("id:quit-confirmation-dialog")).toBe(false);
  expect(app.quit()).toBe(true);
  await app.waitUntil(() => shutdownCalls >= 1);
  app.dispose();
  expect(shutdownCalls).toBeGreaterThanOrEqual(1);
});

test("empty projects directory renders No projects yet without Starter iOS App and opens New project dialog", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [],
      },
    },
  });
  await app.waitFor("id:launcher-empty-state");
  expect(app.texts()).toContain("No projects yet");
  expect(app.texts()).not.toContain("Starter iOS App");

  await app.press("role:button[New project]");
  await app.waitFor("Creates a local workspace.");
  expect(app.shows("label:Project name")).toBe(true);
  expect(app.shows("role:button[Create]")).toBe(true);
});

test("snapFrameCoordinates normalizes negative zero at the return boundary", () => {
  const snapped = snapFrameCoordinates({ width: 393, height: 852 }, -0.4, -0.2, []);
  expect(Object.is(snapped.x, 0)).toBe(true);
  expect(Object.is(snapped.y, 0)).toBe(true);
});

test("canDirectDragPickedElement never hijacks marquee drags on sections, cards, or multi-selections", () => {
  const frame = { width: 1440, height: 4473 };
  const makeEl = (tagName: string, selector: string, rect: PickedElement["rect"], styles: Record<string, string> = {}): PickedElement => ({
    tagName, selector, text: "", rect, styles,
  });

  const smallBtn = makeEl("BUTTON", "button.cta", { x: 40, y: 40, width: 140, height: 44 });
  expect(canDirectDragPickedElement(80, 60, [smallBtn], frame)).toBe(true);
  expect(canDirectDragPickedElement(250, 60, [smallBtn], frame)).toBe(false);

  // Multi-selection union whitespace or direct hits never start element-drag; dragging draws a fresh marquee.
  const secondBtn = makeEl("BUTTON", "button.secondary", { x: 400, y: 400, width: 120, height: 44 });
  expect(canDirectDragPickedElement(200, 200, [smallBtn, secondBtn], frame)).toBe(false);
  expect(canDirectDragPickedElement(80, 60, [smallBtn, secondBtn], frame)).toBe(false);

  // Structural containers and large flow card divs never slide on drag-to-select.
  const section = makeEl("SECTION", "section.agents-band", { x: 0, y: 1200, width: 1440, height: 600 });
  const cardDiv = makeEl("DIV", "div.agent-card", { x: 100, y: 1300, width: 360, height: 240 });
  expect(canDirectDragPickedElement(200, 1400, [section], frame)).toBe(false);
  expect(canDirectDragPickedElement(200, 1400, [cardDiv], frame)).toBe(false);

  // Explicitly positioned overlays remain directly draggable.
  const absCard = makeEl("DIV", "div.floating-card", { x: 100, y: 100, width: 380, height: 240 }, { position: "absolute" });
  expect(canDirectDragPickedElement(200, 200, [absCard], frame)).toBe(true);
});

test("Chat composer groups 3+ selected elements into a single inspectable pill with multi-dismiss support", async () => {
  clearDismissedChatContext();
  dismissChatContextTarget("element:f1:div.a");
  dismissChatContextTarget("element:f1:div.b");
  expect(isChatContextDismissed("element:f1:div.a")).toBe(true);
  expect(isChatContextDismissed("element:f1:div.b")).toBe(true);
  dismissChatContextTargets(["element:f1:div.c", "element:f1:div.d"]);
  expect(isChatContextDismissed("element:f1:div.c")).toBe(true);
  expect(isChatContextDismissed("element:f1:div.d")).toBe(true);
  clearDismissedChatContext();
  expect(isChatContextDismissed("element:f1:div.a")).toBe(false);

  // Anonymous nested divs get ancestor context instead of repeating bare "div".
  expect(formatSelectorLabel("section.agents-band > div.agent-card > div:nth-of-type(2)", "DIV", "")).toBe("div in agent-card");
  const chip = resolveSelectionContext("landing-home-copy", "Landing Home 2", {
    tagName: "H2", selector: "h2.agents-heading", text: "Give your agents a real canvas.",
    rect: { x: 0, y: 0, width: 400, height: 48 }, styles: {},
  });
  expect(chip?.shortLabel).toBe("h2 · agents-heading");
  expect(chip?.frameTitle).toBe("Landing Home 2");

  const app = await open("../e2e/headless-frame-bridge.ts", { ...DESKTOP_OPTS, host: {} });
  await app.press("Starter iOS App");
  await app.waitFor("id:canvas-viewport");
  await app.host.send("frame-message", JSON.stringify({
    type: "design:picked",
    elements: [
      { tagName: "H2", selector: "h2.agents-heading", text: "Heading", rect: { x: 0, y: 0, width: 200, height: 32 }, styles: {} },
      { tagName: "P", selector: "p.lead", text: "Lead copy", rect: { x: 0, y: 40, width: 200, height: 24 }, styles: {} },
      { tagName: "DIV", selector: "div.agent-card > div:nth-of-type(1)", text: "", rect: { x: 0, y: 80, width: 100, height: 100 }, styles: {} },
      { tagName: "BUTTON", selector: "button#cta", text: "Continue", rect: { x: 0, y: 200, width: 140, height: 44 }, styles: {} },
    ],
  }));
  await app.waitFor("id:chat-context-group-trigger");
  expect(app.count("id:chat-context-label")).toBe(1);
  expect(app.shows("text:4 elements · iOS home")).toBe(true);

  await app.press("id:chat-context-group-trigger");
  await app.waitFor("id:chat-context-group-popover");
  expect(app.shows("text:div in agent-card")).toBe(true);
  await app.press("role:button[Remove h2 · agents-heading]");
  await app.waitFor("text:3 elements · iOS home");
  await app.press("id:chat-context-clear-all");
  await app.waitFor("id:chat-context-strip", { state: "gone" });
});

test("sample projects mount all starter frames immediately and stay warm while behind Projects", () => {
  const frames: DesignFrame[] = [
    { id: "ios-home", page: "page-1", title: "iOS home", file: "pages/ios-home.html", device: "ios", profile: "iphone-15", width: 393, height: 852, x: 0, y: 0, round: 1, references: [], adopted: [], status: "draft", notes: "" },
    { id: "web-page", page: "page-1", title: "Web page", file: "pages/web-page.html", device: "web", profile: "web", width: 1280, height: 832, x: 0, y: 952, round: 1, references: [], adopted: [], status: "draft", notes: "" },
    { id: "desktop-app", page: "page-1", title: "Desktop app", file: "pages/desktop-app.html", device: "desktop", profile: "mac-window", width: 1440, height: 900, x: 1360, y: 952, round: 1, references: [], adopted: [], status: "draft", notes: "" },
  ];
  const fg = signal(true);
  const warm = signal(true);
  const bounds = computeCanvasBounds(frames, [], []);
  const camera = createWorkspaceCamera(() => "starter-ios-app:page-1", () => bounds, fg);
  const stage = createCanvasVectorStage({
    slug: "starter-ios-app",
    camera,
    webViewRefs: {},
    foreground: fg,
    retainWarm: warm,
    isRustSource: () => false,
    activePageId: () => "page-1",
    currentTool: () => "select",
    activeFrameId: () => null,
    selectedFrameIds: () => [],
    selectedFrameIdSet: () => new Set(),
    workingFrameIdSet: () => new Set(),
    pageFrames: () => frames,
    canvasRaceLayouts: () => [],
    isDraggingAny: () => false,
    clearHoverIfActive: () => {},
  });

  // All 3 starter frames mount immediately (ios-home is not starved by desktop-app's 1440x900 area).
  expect(frames.every((f) => stage.shouldMountLiveWebView(f))).toBe(true);
  expect(stage.shouldPauseWebViewNow("ios-home")).toBe(false);

  // Switching to Projects keeps the single retained workspace warm (no tear-down flash), while pausing it.
  fg.set(false);
  expect(frames.every((f) => stage.shouldMountLiveWebView(f))).toBe(true);
  expect(stage.shouldPauseWebViewNow("ios-home")).toBe(true);

  // Switching to another workspace drops retainWarm and releases live WebViews.
  warm.set(false);
  expect(frames.some((f) => stage.shouldMountLiveWebView(f))).toBe(false);
});

test("Live Preview displays dimensions, switches responsive sizes, rotates, and applies custom viewport sizes", async () => {
  const sampleWeb: DesignFrame = {
    id: "web-page", page: "page-1", title: "Web page", file: "pages/web-page.html",
    device: "web", profile: "web", width: 1280, height: 832, x: 0, y: 0, round: 1,
    references: [], adopted: [], status: "draft", notes: "",
  };
  const mobilePreset = PREVIEW_VIEWPORT_PRESETS.find((p) => p.id === "mobile");
  expect(mobilePreset).toBeTruthy();
  if (mobilePreset) {
    const overridden = resolvePreviewStageFrame(sampleWeb, mobilePreset);
    expect(overridden?.width).toBe(390);
    expect(overridden?.height).toBe(844);
    expect(overridden?.device).toBe("ios");
    expect(resolvePreviewStageFrame(sampleWeb, null)?.width).toBe(1280);
  }

  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.press("id:frame-header-web-page");
  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("id:preview-viewport-menu >> text:1280 × 832");

  // Switch to Mobile responsive preset
  await app.press("id:preview-viewport-menu");
  await app.waitFor("id:preview-viewport-preset-mobile");
  await app.press("id:preview-viewport-preset-mobile");
  await app.waitFor("id:preview-viewport-menu >> text:390 × 844");

  // Rotate orientation
  await app.press("id:preview-viewport-menu");
  await app.press("id:preview-viewport-rotate");
  await app.waitFor("id:preview-viewport-menu >> text:844 × 390");

  // Enter custom dimensions via the inline bar
  await app.press("id:preview-viewport-menu");
  await app.press("id:preview-viewport-custom");
  await app.waitFor("id:preview-custom-size-bar");
  await app.clear("id:preview-custom-width-input");
  await app.type("id:preview-custom-width-input", "1024");
  await app.clear("id:preview-custom-height-input");
  await app.type("id:preview-custom-height-input", "768");
  await app.press("id:preview-custom-apply-btn");
  await app.waitFor("id:preview-viewport-menu >> text:1024 × 768");

  // Reset to original frame size
  await app.press("id:preview-viewport-menu");
  await app.press("id:preview-viewport-original");
  await app.waitFor("id:preview-viewport-menu >> text:1280 × 832");
});

test("canvas marquee matches outer device bezel bounds and stays above WebViews on normal canvases", () => {
  const iosFrame: DesignFrame = {
    id: "ios-home", page: "page-1", title: "iOS home", file: "pages/ios-home.html",
    device: "ios", profile: "ios", width: 393, height: 852, x: 100, y: 100, round: 1,
    references: [], adopted: [], status: "draft", notes: "",
  };
  const chromeOn = signal(true);
  const frames = signal<DesignFrame[]>([iosFrame]);
  const selectedRefs = signal<string[]>([]);
  const camera = createWorkspaceCamera(
    () => "demo:page-1",
    () => computeCanvasBounds([iosFrame], [], []),
    () => true,
    () => true,
  );
  camera.onViewportLayout({ bounds: { origin: { x: 0, y: 0 }, size: { width: 1200, height: 900 } } });
  camera.handleSetZoom(1);
  const pageOrigin = camera.viewportPageOrigin;
  // Compute bezel-only strip just past raw width (100 + 393 = 493), inside outer bezel width (100 + 393 + 24 = 517).
  const startScreenX = pageOrigin.x + camera.worldToScreenX(camera.docToWorldX(498));
  const startScreenY = pageOrigin.y + camera.worldToScreenY(camera.docToWorldY(200));
  const endScreenX = pageOrigin.x + camera.worldToScreenX(camera.docToWorldX(512));
  const endScreenY = pageOrigin.y + camera.worldToScreenY(camera.docToWorldY(260));

  const pointer = createCanvasPointer({
    slug: "demo",
    camera,
    webViewRefs: {},
    mirrorVectorStage: () => {},
    isTurnBusy: () => false,
    useMetalCanvas: () => true,
    currentTool: () => "select",
    isSpaceHeld: () => false,
    isChromeOn: chromeOn,
    activeFrameId: () => selectedFrameIds()[0] ?? null,
    selectedFrameIds,
    selectedFrameIdSet: () => new Set(selectedFrameIds()),
    selectedRefIds: selectedRefs,
    selectedRefIdSet: () => new Set(selectedRefs()),
    setSelectedRefIds: (ids) => selectedRefs.set(ids),
    toggleRefInSelection: () => {},
    framesById: () => new Map([[iosFrame.id, iosFrame]]),
    pageFrames: frames,
    renderablePageFrames: frames,
    visiblePageReferences: () => [],
    visibleRefById: () => new Map(),
    clearPickedElement: () => {},
    finishActiveInlineEdit: () => {},
    isDomInlineEditing: () => false,
    focusFrameWebView: () => {},
    pickCanvasElementAt: () => {},
    previewReferenceFullSize: () => {},
    startRenameFrame: () => {},
    isRenamingFrame: () => false,
    dismissTransientUi: () => {},
  });

  setSelectedFrameIds([]);
  pointer.startBackdropMarquee({ x: startScreenX, y: startScreenY });
  pointer.onMove({ x: endScreenX, y: endScreenY });
  // Small Metal canvas (<= 64 frames) renders DOM marquee above WebViews and hits outer bezel.
  expect(pointer.marqueeRect()).toEqual({ x: 498, y: 200, width: 14, height: 60 });
  expect(selectedFrameIds()).toEqual(["ios-home"]);
  pointer.onUp({ fromViewport: true });

  // With device chrome off, the same outer-bezel-only drag does not intersect the raw frame.
  chromeOn.set(false);
  setSelectedFrameIds([]);
  pointer.startBackdropMarquee({ x: startScreenX, y: startScreenY });
  pointer.onMove({ x: endScreenX, y: endScreenY });
  expect(selectedFrameIds()).toEqual([]);
  pointer.onUp({ fromViewport: true });
});
