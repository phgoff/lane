import { expect, open, test } from "nsh/test";
import { currentLiveStepSummary } from "../components/AgentActivityDisclosure";
import {
  buildCursorWaypoints,
  evalCursorGlidePoint,
  formatCursorStatus,
  glideDurationMs,
  groupCursorTracks,
  isTransientCursorAction,
  nextWaypointIndex,
} from "../components/AgentCanvasCursor";
import { extractMentionedFrameIds, matchFrameInText, resolveCompactAgentLabel, resolveSquadSlotDisplayLabel } from "../store/agent";
import {
  type AgentElementTarget,
  clearAgentTargetsForFrame,
  clearAllAgentTargetsForProject,
  diffChangedLayerTargets,
  extractSelectorClues,
  finishAllAgentWorkForProject,
  matchLayersForClues,
  reconcileAgentLayerDiff,
  setAgentBuildingTargets,
  snapshotAgentBeforeLayers,
  visibleCursorTargetsForFrame,
} from "../store/agent-targets";
import type { LayerNode } from "../types";
import { CORE_MODULE_STUBS, DESKTOP_OPTS, STUB_TURN_EVENTS } from "./helpers";

test("matchFrameInText and extractMentionedFrameIds distinguish cloned prefix IDs", () => {
  const frames = [
    { id: "landing-home", file: "pages/landing-home.html" },
    { id: "landing-home-copy", file: "pages/landing-home-copy.html" },
  ];

  expect(
    matchFrameInText(frames, "grep -rn font pages/landing-home-copy.html")?.id,
  ).toBe("landing-home-copy");
  expect(
    matchFrameInText(frames, "MCP Tool get_design_screenshot landing-home-copy")?.id,
  ).toBe("landing-home-copy");
  expect(
    matchFrameInText(frames, "pages/landing-home.html")?.id,
  ).toBe("landing-home");
  expect(
    extractMentionedFrameIds("@frame:landing-home-copy Critique this landing page", frames),
  ).toEqual(["landing-home-copy"]);
});

test("working indicator appears above active frame while running and chat history renames/deletes", async () => {
  const runningApp = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpNextBatch": {
          status: "running",
          events: [
            ...STUB_TURN_EVENTS,
            {
              seq: 4,
              turnId: "turn-1",
              kind: "status",
              message: "Reusing warm agent session",
              toolName: "phase",
              permissionId: null,
              tsMs: 1732500000300,
            },
          ],
        },
      },
    },
  });
  await runningApp.press("Starter iOS App");
  await runningApp.press("id:frame-header-ios-home");

  await runningApp.type("label:Ask the agent…", "Refine iOS home");
  await runningApp.press("role:button[Send]");
  await runningApp.waitFor("id:frame-working-indicator");
  expect(runningApp.shows("role:button[Stop turn]")).toBe(true);
  expect(runningApp.shows("id:canvas-agent-cursor-layer")).toBe(true);
  expect(runningApp.shows("id:agent-canvas-cursor")).toBe(true);
  expect(runningApp.shows("id:agent-canvas-cursor-1")).toBe(false);
  expect(runningApp.shows("id:agent-canvas-cursor-icon")).toBe(true);
  expect(runningApp.shows("id:frame-selection-ring-ios-home")).toBe(false);
  expect(runningApp.texts().some((t) => /Reusing warm/i.test(t))).toBe(false);
  expect(runningApp.shows("id:agent-canvas-cursor >> text:Thinking")).toBe(true);
  const pillBox = runningApp.layout("id:agent-canvas-cursor-pill");
  expect(pillBox?.width ?? 0).toBeGreaterThan(55);
  expect(pillBox?.width ?? 999).toBeLessThanOrEqual(152);
  expect(pillBox?.height ?? 99).toBeLessThanOrEqual(24);

  const indicator = "id:frame-working-indicator";
  const beam = "id:frame-working-beam";
  const before = runningApp.layout(indicator);
  const shaderBox = runningApp.layout(beam);
  expect(before?.width ?? 0).toBeGreaterThan(0);
  expect(before?.height ?? 0).toBeGreaterThan(0);
  expect(shaderBox?.width ?? 0).toBeGreaterThan(0);
  await runningApp.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await runningApp.keyboard.press("mod+plus");
  // Perimeter beam shader stays fixed to canvas viewport bounds across zoom (zero Metal texture reallocation).
  expect(runningApp.layout(beam)?.width).toBe(shaderBox?.width);
  expect(runningApp.layout(beam)?.height).toBe(shaderBox?.height);

  await runningApp.press("role:button[Chat history]");
  await runningApp.waitFor("History");
  await runningApp.press("role:button[Rename] >> nth=0");
  await runningApp.clear("label:Rename chat");
  await runningApp.type("label:Rename chat", "Refined Hero Session");
  await runningApp.press("role:button[Save]");
  await runningApp.waitFor("Refined Hero Session");
});

test("real agent targets match DOM selectors, diff live multi-element edits, and never fake-wander while thinking", () => {
  const mainLayer: LayerNode = {
    selector: "body > main",
    tag: "main",
    label: "main",
    depth: 0,
    childCount: 3,
    rect: { x: 0, y: 0, width: 1440, height: 4000 },
  };
  const headerLayer: LayerNode = {
    selector: "header.site-header",
    parentSelector: "body > main",
    tag: "header",
    label: "Lane",
    depth: 1,
    childCount: 2,
    rect: { x: 0, y: 0, width: 1440, height: 72 },
  };
  const heroTitleLayer: LayerNode = {
    selector: "section#hero > h1.hero-title",
    parentSelector: "section#hero",
    tag: "h1",
    label: "Old headline",
    depth: 2,
    childCount: 0,
    rect: { x: 120, y: 140, width: 640, height: 96 },
  };
  const pricingLayer: LayerNode = {
    selector: "section#pricing",
    parentSelector: "body > main",
    tag: "section",
    label: "Pricing",
    depth: 1,
    childCount: 2,
    rect: { x: 80, y: 1200, width: 1280, height: 480 },
  };
  const beforeLayers: LayerNode[] = [mainLayer, headerLayer, heroTitleLayer, pricingLayer];

  // Pure thinking / file extensions / hex colors produce zero bogus element clues
  const sampleHex = `#${"0066"}${"ff"}`;
  expect(extractSelectorClues(`Thinking about pages/landing-home.html with ${sampleHex}`)).toEqual([]);
  expect(matchLayersForClues(beforeLayers, [], 1440, 4000)).toEqual([]);

  // Explicit @element or #id/.class clues match the exact real DOM rects
  const clues = extractSelectorClues("Editing @element:section#hero > h1.hero-title and #pricing");
  const matched = matchLayersForClues(beforeLayers, clues, 1440, 4000);
  expect(matched.map((t) => t.selector)).toEqual([
    "section#hero > h1.hero-title",
    "section#pricing",
  ]);
  expect(matched[0]?.state).toBe("building");

  // Live DOM diff detects multiple simultaneous edits (text change + newly added CTA + collapsed section)
  const afterLayers: LayerNode[] = [
    mainLayer,
    headerLayer,
    {
      ...heroTitleLayer,
      label: "Where agents craft real apps.",
    },
    pricingLayer,
    {
      selector: "section#hero > button.cta-primary",
      parentSelector: "section#hero",
      tag: "button",
      label: "Download for macOS",
      depth: 2,
      childCount: 0,
      rect: { x: 120, y: 280, width: 220, height: 48 },
    },
  ];

  const diffed = diffChangedLayerTargets(beforeLayers, afterLayers, 1440, 4000);
  expect(diffed.map((t) => t.selector)).toEqual([
    "section#hero > h1.hero-title",
    "section#hero > button.cta-primary",
  ]);
  expect(diffed.every((t) => t.state === "updated")).toBe(true);

  // Store reconciliation publishes live targets and clears cleanly
  snapshotAgentBeforeLayers("demo", "landing-home", beforeLayers);
  const reconciled = reconcileAgentLayerDiff("demo", "landing-home", afterLayers, 1440, 4000, true);
  expect(reconciled.length).toBe(2);
  clearAgentTargetsForFrame("demo", "landing-home");
});

test("working cursor filters session noise, deduplicates to one cursor per agent, and glides smoothly", () => {
  // Internal session/boot/truncated phase noise never leaks into cursor badges
  expect(isTransientCursorAction("Reusing warm age")).toBe(true);
  expect(isTransientCursorAction("Reusing warm agent session")).toBe(true);
  expect(isTransientCursorAction("Run update_steps")).toBe(true);
  expect(formatCursorStatus("Reusing warm age", "thinking")).toBe("Thinking");
  expect(formatCursorStatus("Reusing warm agent session", "writing")).toBe("Editing");
  expect(formatCursorStatus("Starting agent s", "reviewing")).toBe("Inspecting");
  expect(formatCursorStatus("Run update_steps", "research")).toBe("Exploring");
  expect(formatCursorStatus("Connecting", "thinking")).toBe("Thinking");
  expect(formatCursorStatus("Building", "writing")).toBe("Building");
  expect(formatCursorStatus("Inspecting", "reviewing")).toBe("Inspecting");
  expect(formatCursorStatus("Construct", "research")).toBe("Designing");
  expect(formatCursorStatus("Building", "writing", "updated")).toBe("Live");

  // Multiple matched elements for the same agent collapse into strictly one cursor track
  const now = Date.now();
  const multiTargets: AgentElementTarget[] = [
    { id: "build:a", selector: "nav > a", tag: "a", label: "a", rect: { x: 420, y: 18, width: 55, height: 16 }, state: "building", updatedAt: now },
    { id: "build:features", selector: "section.features", tag: "section", label: "section · features", rect: { x: 0, y: 920, width: 1440, height: 864 }, state: "building", updatedAt: now },
    { id: "build:race", selector: "section.race", tag: "section", label: "section · race", rect: { x: 0, y: 1820, width: 1440, height: 1002 }, state: "building", updatedAt: now },
  ];

  const singleAgentTracks = groupCursorTracks(multiTargets, true, "Antigravity");
  expect(singleAgentTracks.length).toBe(1);
  expect(singleAgentTracks[0]?.label).toBe("Antigravity");
  expect(singleAgentTracks[0]?.targets.length).toBe(3);

  // Active frame with zero matched targets still shows one live patrolling cursor; idle with zero shows none
  expect(groupCursorTracks([], true, "Antigravity").length).toBe(1);
  expect(groupCursorTracks([], false, "Antigravity").length).toBe(0);

  // Distinct squad agents each get their own single cursor
  const squadTracks = groupCursorTracks([
    { ...multiTargets[0], agentLabel: "Claude" },
    { ...multiTargets[1], agentLabel: "Claude" },
    { ...multiTargets[2], agentLabel: "Codex" },
  ], true, "Antigravity");
  expect(squadTracks.map((t) => `${t.label}:${t.targets.length}`)).toEqual(["Claude:2", "Codex:1"]);

  // Multi-target waypoints target each rect cleanly and ping-pong smoothly
  const multiPts = buildCursorWaypoints(multiTargets, 1440, 4000);
  expect(multiPts.map((p) => p.targetIndex)).toEqual([0, 1, 2]);
  expect(nextWaypointIndex(0, 3, 1, true)).toEqual({ index: 1, direction: 1 });
  expect(nextWaypointIndex(1, 3, 1, true)).toEqual({ index: 2, direction: 1 });
  expect(nextWaypointIndex(2, 3, 1, true)).toEqual({ index: 1, direction: -1 });
  expect(nextWaypointIndex(0, 3, -1, true)).toEqual({ index: 1, direction: 1 });

  // Single tiny target orbits with visible movement; zero-target tall frame stays in upper/mid viewport
  const tinyPts = buildCursorWaypoints([multiTargets[0]], 1440, 4000);
  expect(tinyPts.length).toBe(4);
  expect(Math.hypot(tinyPts[1].x - tinyPts[0].x, tinyPts[1].y - tinyPts[0].y)).toBeGreaterThan(20);
  const framePts = buildCursorWaypoints([], 1440, 4000);
  expect(framePts.length).toBe(4);
  expect(framePts.every((p) => p.targetIndex === -1 && p.y < 1700)).toBe(true);

  // Curved Bezier glide hits exact endpoints and bows smoothly mid-flight
  const from = { x: 100, y: 120 };
  const to = { x: 640, y: 880 };
  expect(evalCursorGlidePoint(from, to, 0, 1)).toEqual(from);
  expect(evalCursorGlidePoint(from, to, 1, 1)).toEqual(to);
  const midPos = evalCursorGlidePoint(from, to, 0.5, 1);
  const midNeg = evalCursorGlidePoint(from, to, 0.5, -1);
  expect(Math.abs(midPos.x - midNeg.x)).toBeGreaterThan(10);
  expect(glideDurationMs(50)).toBeGreaterThanOrEqual(460);
  expect(glideDurationMs(2000)).toBeLessThanOrEqual(980);
});

test("cursor strips leaked building targets when idle, uses compact model names, and desynchronizes squad motion", () => {
  const now = Date.now();
  const buildTarget: AgentElementTarget = {
    id: "build:card",
    selector: "section#card",
    tag: "section",
    label: "section · card",
    rect: { x: 24, y: 120, width: 320, height: 140 },
    state: "building",
    agentId: "primary-agent",
    agentLabel: "4 Neon",
    agentHarness: "antigravity",
    updatedAt: now,
  };
  const updatedTarget: AgentElementTarget = {
    id: "live:cta",
    selector: "button.cta",
    tag: "button",
    label: "button · cta",
    rect: { x: 24, y: 320, width: 180, height: 44 },
    state: "updated",
    expiresAt: now + 2500,
    agentId: "primary-agent",
    agentLabel: "4 Neon",
    agentHarness: "antigravity",
    updatedAt: now,
  };

  setAgentBuildingTargets("cursor-guard", "frame-a", [buildTarget]);
  setAgentBuildingTargets("cursor-guard", "frame-b", [buildTarget, updatedTarget]);

  // Non-working frames NEVER render stale building targets (only live post-edit updates).
  expect(visibleCursorTargetsForFrame("cursor-guard", "frame-a", true).length).toBe(1);
  expect(visibleCursorTargetsForFrame("cursor-guard", "frame-a", false)).toEqual([]);
  expect(visibleCursorTargetsForFrame("cursor-guard", "frame-b", false).map((t) => t.id)).toEqual(["live:cta"]);

  // Finishing all project work clears building targets across EVERY frame while keeping active reveals.
  finishAllAgentWorkForProject("cursor-guard");
  expect(visibleCursorTargetsForFrame("cursor-guard", "frame-a", true)).toEqual([]);
  expect(visibleCursorTargetsForFrame("cursor-guard", "frame-b", true).map((t) => t.id)).toEqual(["live:cta"]);

  // Hard project clear removes every remaining target immediately.
  clearAllAgentTargetsForProject("cursor-guard");
  expect(visibleCursorTargetsForFrame("cursor-guard", "frame-b", true)).toEqual([]);

  // Compact model labels & Squad slot names show the model (never an account name + number).
  expect(resolveCompactAgentLabel("antigravity", "Gemini 4 Neon")).toBe("4 Neon");
  expect(resolveSquadSlotDisplayLabel("antigravity", "Gemini 4 Hydrogen")).toBe("4 Hydrogen");
  expect(resolveSquadSlotDisplayLabel("antigravity", "Gemini 4 Neon")).toBe("4 Neon");

  // Cursor tracks preserve harness metadata for icon rendering.
  const tracks = groupCursorTracks([buildTarget], true, "4 Neon", undefined, "primary-agent", "antigravity");
  expect(tracks.length).toBe(1);
  expect(tracks[0]?.label).toBe("4 Neon");
  expect(tracks[0]?.harness).toBe("antigravity");

  // Two squad cursors on identical frame sizes get distinct patrol paths (never moving in lockstep).
  const squadPtsA = buildCursorWaypoints([], 393, 852, 0, 0, "squad-1-frame-a:frame-a");
  const squadPtsB = buildCursorWaypoints([], 393, 852, 0, 0, "squad-2-frame-b:frame-b");
  expect(squadPtsA.length).toBe(4);
  expect(squadPtsB.length).toBe(4);
  const sigA = squadPtsA.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join("|");
  const sigB = squadPtsB.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join("|");
  expect(sigA).not.toBe(sigB);

  // When a frame has real DOM layers, zero-target patrol visits distinct real landmarks on that frame.
  const sampleLayers: LayerNode[] = [
    { selector: "header.top", tag: "header", label: "Header", depth: 1, childCount: 2, rect: { x: 16, y: 40, width: 360, height: 56 } },
    { selector: "section.card-a", tag: "section", label: "Card A", depth: 1, childCount: 3, rect: { x: 16, y: 140, width: 360, height: 120 } },
    { selector: "section.card-b", tag: "section", label: "Card B", depth: 1, childCount: 3, rect: { x: 16, y: 310, width: 360, height: 120 } },
    { selector: "button.primary", tag: "button", label: "Continue", depth: 2, childCount: 0, rect: { x: 24, y: 490, width: 345, height: 48 } },
  ];
  const landmarkPtsA = buildCursorWaypoints([], 393, 852, 0, 0, "squad-1-frame-a:frame-a", sampleLayers);
  const landmarkPtsB = buildCursorWaypoints([], 393, 852, 0, 0, "squad-2-frame-b:frame-b", sampleLayers);
  expect(landmarkPtsA.length).toBeGreaterThanOrEqual(2);
  expect(landmarkPtsA.every((p) => p.targetIndex === -1)).toBe(true);
  expect(
    landmarkPtsA.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join("|"),
  ).not.toBe(
    landmarkPtsB.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join("|"),
  );
});

test("live turn status strip never replays completed file steps when waiting for the next action", () => {
  expect(
    currentLiveStepSummary([
      { id: "s1", label: "File pages/web-explore.html", kind: "edit", status: "done" },
      { id: "s2", label: "File pages/web-stay.html", kind: "edit", status: "done" },
    ]),
  ).toEqual({ label: "Thinking…", kind: "think" });

  expect(
    currentLiveStepSummary([
      { id: "s1", label: "File pages/web-stay.html", kind: "edit", status: "done" },
      { id: "s2", label: "sh render-design", kind: "tool", status: "running" },
    ]),
  ).toEqual({ label: "sh render-design", kind: "tool" });

  expect(
    currentLiveStepSummary(
      [{ id: "s1", label: "File pages/web-stay.html", kind: "edit", status: "done" }],
      true,
    ),
  ).toEqual({ label: "Compacting context…", kind: "compaction" });
});
