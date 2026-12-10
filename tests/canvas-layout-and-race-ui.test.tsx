import { expect, open, test } from "nsh/test";
import type { RaceSession } from "../bridge/race";
import { computeCanvasRaceLayouts } from "../components/canvas-vector-stage";
import { formatRaceStatusChipLabel } from "../components/CanvasArtboardSurface";
import { clampLeadingMaxWidth } from "../components/CanvasOverlayHeaders";
import { resolveRacePageId } from "../store/agent";
import {
  createMultiDropPlacer,
  REFERENCE_DROP_GAP_X,
  REFERENCE_DROP_GAP_Y,
} from "../store/comments-refs";
import type { DesignFrame } from "../types";
import {
  cloneStarterProject,
  CORE_MODULE_STUBS,
  DESKTOP_OPTS,
  STUB_RACE_SESSION,
} from "./helpers";

function makeFrame(id: string, x: number, y: number, width: number, height: number): DesignFrame {
  return {
    id,
    page: "page-1",
    title: id,
    file: `pages/${id}.html`,
    device: "ios",
    profile: "iphone-16-pro",
    width,
    height,
    x,
    y,
    round: 1,
    references: [],
    adopted: [],
    status: "draft",
  };
}

function makeRace(
  raceId: string,
  overrides: Partial<RaceSession> = {},
): RaceSession {
  return {
    ...STUB_RACE_SESSION,
    raceId,
    canvasX: null,
    canvasY: null,
    ...overrides,
  };
}

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

test("createMultiDropPlacer places multiple dropped images side-by-side and wraps rows cleanly", () => {
  const placer = createMultiDropPlacer({ x: 100, y: 200 });
  const sizes = [
    { width: 393, height: 852 },
    { width: 600, height: 400 },
    { width: 280, height: 360 },
    { width: 320, height: 500 },
    { width: 420, height: 420 },
  ];
  const placed: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const s of sizes) {
    const pos = placer.nextPosition();
    const rect = { x: pos.x, y: pos.y, width: s.width, height: s.height };
    placed.push(rect);
    placer.commitPlaced(rect);
  }

  // First 4 sit on row 0 with exact horizontal gaps
  expect(placed[0]).toEqual({ x: 100, y: 200, width: 393, height: 852 });
  expect(placed[1]?.x).toBe(100 + 393 + REFERENCE_DROP_GAP_X);
  expect(placed[1]?.y).toBe(200);
  expect(placed[2]?.x).toBe(placed[1].x + 600 + REFERENCE_DROP_GAP_X);
  expect(placed[3]?.x).toBe(placed[2].x + 280 + REFERENCE_DROP_GAP_X);

  // 5th wraps cleanly to row 1 below the tallest item in row 0 (852)
  expect(placed[4]?.x).toBe(100);
  expect(placed[4]?.y).toBe(200 + 852 + REFERENCE_DROP_GAP_Y);

  // Zero pairwise overlap
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      expect(boxesOverlap(placed[i], placed[j])).toBe(false);
    }
  }
});

test("computeCanvasRaceLayouts never places a new race on top of existing or positioned races", () => {
  const frames = [makeFrame("f1", 0, 0, 393, 852)];

  // Case 1: Two unpositioned races (newest-first: [Race 2, Race 1])
  const race1 = makeRace("race-1");
  const race2 = makeRace("race-2");
  const single = computeCanvasRaceLayouts([race1], frames);
  const pair = computeCanvasRaceLayouts([race2, race1], frames);

  expect(pair).toHaveLength(2);
  const p2 = pair[0];
  const p1 = pair[1];
  // Race 1 stays anchored where it was before Race 2 started
  expect(p1?.sectionX).toBe(single[0]?.sectionX);
  expect(p1?.sectionY).toBe(single[0]?.sectionY);
  // Race 2 lands cleanly clear below Race 1
  expect(
    boxesOverlap(
      { x: p1.sectionX, y: p1.sectionY, width: p1.sectionW, height: p1.sectionH },
      { x: p2.sectionX, y: p2.sectionY, width: p2.sectionW, height: p2.sectionH },
    ),
  ).toBe(false);
  expect(p2.sectionY).toBeGreaterThanOrEqual(p1.sectionY + p1.sectionH + 220);

  // Case 2: Race 1 was slightly nudged/persisted right over the default anchor, then Race 2 starts
  const nudgedRace1 = makeRace("race-1", {
    canvasX: (single[0]?.sectionX ?? 0) + 12,
    canvasY: (single[0]?.sectionY ?? 0) + 14,
  });
  const afterNudge = computeCanvasRaceLayouts([race2, nudgedRace1], frames);
  expect(
    boxesOverlap(
      { x: afterNudge[0].sectionX, y: afterNudge[0].sectionY, width: afterNudge[0].sectionW, height: afterNudge[0].sectionH },
      { x: afterNudge[1].sectionX, y: afterNudge[1].sectionY, width: afterNudge[1].sectionW, height: afterNudge[1].sectionH },
    ),
  ).toBe(false);

  // Case 3: Race 1 dragged far right -> new Race 2 can cleanly take the default slot
  const farRace1 = makeRace("race-1", {
    canvasX: (single[0]?.sectionX ?? 0) + 2400,
    canvasY: single[0]?.sectionY ?? 0,
  });
  const withFar = computeCanvasRaceLayouts([race2, farRace1], frames);
  expect(withFar[0]?.sectionY).toBe(single[0]?.sectionY);
  expect(
    boxesOverlap(
      { x: withFar[0].sectionX, y: withFar[0].sectionY, width: withFar[0].sectionW, height: withFar[0].sectionH },
      { x: withFar[1].sectionX, y: withFar[1].sectionY, width: withFar[1].sectionW, height: withFar[1].sectionH },
    ),
  ).toBe(false);
});

test("clampLeadingMaxWidth strictly bounds header text within visual width and trailing reserve", () => {
  expect(clampLeadingMaxWidth(30, 1200, 4, 640)).toBeLessThanOrEqual(26);
  expect(clampLeadingMaxWidth(120, 1200, 4, 640)).toBeLessThanOrEqual(116);
  expect(clampLeadingMaxWidth(152, 1200, 116, 640)).toBeLessThanOrEqual(36);
  expect(clampLeadingMaxWidth(900, 1200, 116, 640)).toBeLessThanOrEqual(640 - 116);
});

test("formatRaceStatusChipLabel produces clean status strings", () => {
  expect(formatRaceStatusChipLabel("running", "Starting agent…", false)).toBe("Building screen...");
  expect(formatRaceStatusChipLabel("running", "Queued…", false)).toBe("Building screen...");
  expect(formatRaceStatusChipLabel("running", "Editing HTML", true)).toBe("Refining screen...");
  expect(formatRaceStatusChipLabel("ready", null, false)).toBe("Ready to race");
  expect(formatRaceStatusChipLabel("failed", null, false)).toBe("Run failed");
  expect(formatRaceStatusChipLabel("completed", null, false)).toBe("Loading preview...");
});

test("running race renders diagonal shimmer and centered Building screen chip without static text dump", async () => {
  const starter = cloneStarterProject();
  const runningRace = makeRace("race-running-1", {
    status: "running",
    prompt: "Redesign hero screen",
    candidates: STUB_RACE_SESSION.candidates.map((c) => ({
      ...c,
      status: "running",
      revision: 0,
      activity: "Starting agent…",
    })),
  });
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    width: 5100,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starter],
        "DesignCore.raceList": [runningRace],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.waitFor("id:race-building-shimmer-cand-1-opencode");
  await app.waitFor("id:race-progress-overlay-cand-1-opencode >> text:Building screen...");
  await app.waitFor("id:race-building-shimmer-cand-2-claude");
  await app.waitFor("id:race-progress-overlay-cand-2-claude >> text:Building screen...");
  expect(app.shows("text:Working…")).toBe(false);
});

test("two races render on canvas without overlapping sections", async () => {
  const starter = cloneStarterProject();
  const race1 = makeRace("race-1", {
    status: "completed",
    prompt: "Compare two layout options",
    canvasX: 2800,
    canvasY: -56,
  });
  const race2 = makeRace("race-2", {
    status: "running",
    prompt: "clone this",
    candidates: STUB_RACE_SESSION.candidates.map((c, i) => ({
      ...c,
      candidateId: `r2-cand-${i + 1}`,
      status: "running",
      revision: 0,
    })),
  });
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    width: 5100,
    height: 2600,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starter],
        "DesignCore.raceList": [race2, race1],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.waitFor("id:canvas-race-section-race-1");
  await app.waitFor("id:canvas-race-section-race-2");
  const r1 = app.layout("id:canvas-race-section-race-1");
  const r2 = app.layout("id:canvas-race-section-race-2");
  expect(r1).toBeTruthy();
  expect(r2).toBeTruthy();
  if (r1 && r2) {
    expect(boxesOverlap(r1, r2)).toBe(false);
  }
});

test("races stay scoped to their page and Race Board aligns Play buttons across Active and Switch rows", async () => {
  const frames = [
    { id: "f-p1", file: "pages/p1.html", page: "page-1" },
    { id: "f-p2", file: "pages/p2.html", page: "page-2" },
  ];
  expect(resolveRacePageId({ targetPageId: "page-2", targetFrameId: "f-p1", targetFile: null }, frames, "page-1")).toBe("page-2");
  expect(resolveRacePageId({ targetPageId: null, targetFrameId: "f-p2", targetFile: null }, frames, "page-1")).toBe("page-2");
  expect(resolveRacePageId({ targetPageId: null, targetFrameId: null, targetFile: "pages/p2.html" }, frames, "page-1")).toBe("page-2");
  expect(resolveRacePageId({ targetPageId: null, targetFrameId: "deleted", targetFile: null }, frames, "page-1")).toBe("page-1");

  const starter = cloneStarterProject();
  starter.project.pages.push({ id: "page-2", title: "Page 2" });
  const promotedRace = makeRace("race-p1", {
    status: "promoted",
    winnerCandidateId: "cand-1-opencode",
    targetFrameId: "ios-home",
    targetFile: "pages/ios-home.html",
    targetPageId: "page-1",
    prompt: "Refine home screen",
  });
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    width: 5100,
    height: 2600,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starter],
        "DesignCore.raceList": [promotedRace],
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:canvas-race-section-race-p1");

  // Open Race Board on Page 1 and verify Active vs Switch Play buttons align horizontally.
  await app.press("id:tool-race");
  await app.waitFor("id:race-session-race-p1");
  const playActive = app.layout("id:race-candidate-cand-1-opencode >> role:button[Play OpenCode live]");
  const playSwitch = app.layout("id:race-candidate-cand-2-claude >> role:button[Play Claude Code live]");
  expect(playActive).toBeTruthy();
  expect(playSwitch).toBeTruthy();
  if (playActive && playSwitch) {
    expect(Math.abs(playActive.x - playSwitch.x)).toBeLessThanOrEqual(1);
  }

  // Switch to Page 2: Page 1 race disappears from both canvas and Race Board.
  await app.press("id:page-menu-trigger");
  await app.press("text:Page 2");
  await app.waitFor("id:canvas-race-section-race-p1", { state: "gone" });
  expect(app.shows("id:race-session-race-p1")).toBe(false);

  // Switch back to Page 1: race returns.
  await app.press("id:page-menu-trigger");
  await app.press("text:Page 1");
  await app.waitFor("id:canvas-race-section-race-p1");
  expect(app.shows("id:race-session-race-p1")).toBe(true);
});
