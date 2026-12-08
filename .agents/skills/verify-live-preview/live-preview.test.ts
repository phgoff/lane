import { expect, open, test } from "nsh/test";
import { computePreviewZoomAtPoint } from "../../../components/LivePreviewOverlay";
import { raceSnapshotKey } from "../../../store/snapshots";
import {
  cloneStarterProject,
  CORE_MODULE_STUBS,
  DESKTOP_OPTS,
  STUB_RACE_SESSION,
} from "../../../tests/helpers";

test("Race Live Preview renders cached snapshot cover on open and switch, supports zoom and pan, and unmounts on exit", async () => {
  const starter = cloneStarterProject();
  const primary = starter.project.frames[0];
  if (!primary) throw new Error("Missing starter frame");
  const openCodeLightKey = raceSnapshotKey(
    STUB_RACE_SESSION.raceId,
    "cand-1-opencode",
    "light",
    primary.width,
    primary.height,
  );
  const openCodeDarkKey = raceSnapshotKey(
    STUB_RACE_SESSION.raceId,
    "cand-1-opencode",
    "dark",
    primary.width,
    primary.height,
  );
  const claudeLightKey = raceSnapshotKey(
    STUB_RACE_SESSION.raceId,
    "cand-2-claude",
    "light",
    primary.width,
    primary.height,
  );
  const claudeDarkKey = raceSnapshotKey(
    STUB_RACE_SESSION.raceId,
    "cand-2-claude",
    "dark",
    primary.width,
    primary.height,
  );

  const app = await open("../../../App.tsx", {
    ...DESKTOP_OPTS,
    width: 1480,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starter],
        "DesignCore.frameServerOrigin": "http://127.0.0.1:41234",
        "DesignCore.raceList": [STUB_RACE_SESSION],
        "DesignCore.snapshotList": JSON.stringify([
          openCodeLightKey,
          openCodeDarkKey,
          claudeLightKey,
          claudeDarkKey,
        ]),
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.press("role:button[Race]");
  const playBtn = "id:race-candidate-cand-1-opencode >> role:button[Play OpenCode live]";
  await app.waitFor(playBtn);
  await app.press(playBtn);

  await app.waitFor("id:live-preview-stage");
  // Cached race snapshot must cover the WebView immediately (zero blank white flash).
  await app.waitFor("id:live-preview-cover-ios-home");

  // Switching to sibling candidate keeps a cached cover mounted while the new URL loads.
  await app.press("id:live-preview-model");
  await app.press("role:button[Switch preview to Claude Code]");
  await app.waitFor("id:live-preview-model >> text:Claude Code · iOS home");
  expect(app.shows("id:live-preview-cover-ios-home")).toBe(true);

  // Race Live Preview supports zoom presets and 2D pan dragging.
  await app.press("id:preview-zoom-menu");
  await app.waitFor("id:preview-zoom-preset-150");
  await app.press("id:preview-zoom-preset-150");
  await app.waitFor("id:preview-zoom-menu >> text:150%");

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

  // Exiting preview drops the live preview stage and its WebView.
  await app.press("id:live-preview-stage >> role:button[Exit preview]");
  await app.waitFor("id:live-preview-stage", { state: "gone" });
  expect(app.shows("id:live-preview-webview-ios-home")).toBe(false);
});

test("computePreviewZoomAtPoint keeps the exact pointed pixel pinned under the cursor on both narrow mobile and wide desktop frames", () => {
  // Narrow iOS frame inside a wide 1440x856 stage: zooming to 150% around an off-center cursor
  // must keep that exact document point stationary under the cursor (not snap X back to center).
  const stage = { width: 1440, height: 856 };
  const liveScale = 0.9;
  const liveTx = (stage.width - 393 * liveScale) / 2;
  const liveTy = (stage.height - 852 * liveScale) / 2;
  const focalX = liveTx + 60 * liveScale;
  const focalY = liveTy + 120 * liveScale;

  const zoomed = computePreviewZoomAtPoint({
    outerW: 393,
    outerH: 852,
    stage,
    fitScale: 0.9,
    liveScale,
    liveTx,
    liveTy,
    nextScaleRaw: 2.0,
    focalX,
    focalY,
  });
  const docXAfter = (focalX - zoomed.tx) / zoomed.nextScale;
  const docYAfter = (focalY - zoomed.ty) / zoomed.nextScale;
  expect(Math.abs(docXAfter - 60) < 0.01).toBe(true);
  expect(Math.abs(docYAfter - 120) < 0.01).toBe(true);

  // Tall desktop frame zoomed around top-left corner must also keep that exact corner pinned.
  const desktopTx = 28;
  const desktopTy = 28;
  const desktopFocalX = desktopTx + 140 * 0.96;
  const desktopFocalY = desktopTy + 80 * 0.96;
  const desktopZoomed = computePreviewZoomAtPoint({
    outerW: 1440,
    outerH: 4473,
    stage,
    fitScale: 0.18,
    liveScale: 0.96,
    liveTx: desktopTx,
    liveTy: desktopTy,
    nextScaleRaw: 2.5,
    focalX: desktopFocalX,
    focalY: desktopFocalY,
  });
  expect(Math.abs((desktopFocalX - desktopZoomed.tx) / desktopZoomed.nextScale - 140) < 0.01).toBe(true);
  expect(Math.abs((desktopFocalY - desktopZoomed.ty) / desktopZoomed.nextScale - 80) < 0.01).toBe(true);
});
