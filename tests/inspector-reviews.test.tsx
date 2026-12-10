import { expect, open, test } from "nsh/test";
import { createCanvasPointer, isPointInsidePickedRect } from "../components/canvas-pointer";
import { isStylesheetOnlyUrlChange } from "../components/frame-paint";
import { computeCanvasBounds, createWorkspaceCamera } from "../components/workspace-camera";
import { estimateLayerRowOffsetY } from "../components/WorkspaceInspectorPane";
import {
  addComment,
  addCommentReply,
  attachReferenceToFrame,
  closeChatDrawer,
  closeCommandPalette,
  commentsForProject,
  computePasteOrigin,
  currentPickedElement,
  currentToast,
  deleteComment,
  deleteCommentReply,
  deleteFrames,
  dismissToast,
  duplicateFrame,
  editComment,
  editCommentReply,
  handleWebViewBridgeMessage,
  importCanvasReferenceFile,
  importCanvasReferenceImage,
  isCommandPaletteOpen,
  isDomInlineEditing,
  isInlineEditing,
  isResolvableReferenceSrc,
  layersForFrame,
  localFrameHtml,
  pickedElements,
  redoProject,
  referenceAssetUrl,
  referencesForProject,
  resolvePinReferenceSource,
  seedProjectInMemory,
  setActiveFrameId,
  setActiveProjectSlug,
  setDomInlineEditing,
  setFrameLayers,
  setInlineEditing,
  setPickedElement,
  setPickedElements,
  setUiInputFocused,
  showToast,
  toggleCommandPalette,
  toggleLayerExpanded,
  toggleLeftSidebar,
  undoProject,
  updatePickedElementStyles,
} from "../store";
import { HUGEICONS_DATA } from "../ui/hugeicons-data";
import { cloneStarterProject, CORE_MODULE_STUBS, DESKTOP_OPTS, TEST_STARTER_REFERENCE } from "./helpers";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

test("live-patches picked element styles and handles inline-edit bridge messages", async () => {
  seedProjectInMemory({ ...cloneStarterProject(), source: "sample" });
  setActiveProjectSlug("starter-ios-app");
  try {
    handleWebViewBridgeMessage(
    "starter-ios-app",
    JSON.stringify({
      type: "design:picked",
      elements: [
        {
          tagName: "button",
          selector: "body > main:nth-of-type(1) > button:nth-of-type(1)",
          text: "Continue",
          rect: { x: 24, y: 120, width: 160, height: 44 },
          styles: {
            borderRadius: "8px",
            opacity: "1",
            backgroundColor: "rgb(37, 99, 235)",
            color: "rgb(255, 255, 255)",
            borderWidth: "0px",
            borderColor: "transparent",
            boxShadow: "none",
            padding: "10px 16px",
            gap: "8px",
            fontSize: "14px",
            fontWeight: "500",
            textAlign: "center",
          },
        },
      ],
    }),
    "ios-home",
  );

  expect(currentPickedElement()?.selector).toBe(
    "body > main:nth-of-type(1) > button:nth-of-type(1)",
  );
  updatePickedElementStyles({ borderRadius: "16px" });
  expect(currentPickedElement()?.styles.borderRadius).toBe("16px");
  updatePickedElementStyles({ borderRadius: "9999px" });
  expect(currentPickedElement()?.styles.borderRadius).toBe("9999px");

  // Bug #1: native UI input focus sets isInlineEditing() without flipping isDomInlineEditing()
  setUiInputFocused(true);
  expect(isInlineEditing()).toBe(true);
  expect(isDomInlineEditing()).toBe(false);
  setInlineEditing(false);
  expect(isInlineEditing()).toBe(false);

  handleWebViewBridgeMessage(
    "starter-ios-app",
    JSON.stringify({ type: "design:inline-edit", active: true }),
    "ios-home",
  );
  expect(isDomInlineEditing()).toBe(true);
  expect(isInlineEditing()).toBe(true);

  handleWebViewBridgeMessage(
    "starter-ios-app",
    JSON.stringify({
      type: "design:element-edit",
      prop: "text",
      html: "<!doctype html><html><body><button>Checkout now</button></body></html>",
    }),
    "ios-home",
  );
  handleWebViewBridgeMessage(
    "starter-ios-app",
    JSON.stringify({ type: "design:inline-edit", active: false }),
    "ios-home",
  );
  expect(isDomInlineEditing()).toBe(false);
  expect(isInlineEditing()).toBe(false);

  // Bug #2: deleteFrames prunes per-frame layer cache
  const dup = duplicateFrame("starter-ios-app", "ios-home");
  expect(dup).not.toBeNull();
  if (dup) {
    setFrameLayers("starter-ios-app", dup.id, [
      { selector: "main", tag: "main", label: "Temp layer", depth: 0, childCount: 0 },
    ]);
    expect(layersForFrame("starter-ios-app", dup.id).length).toBe(1);
    deleteFrames("starter-ios-app", [dup.id]);
    expect(layersForFrame("starter-ios-app", dup.id)).toEqual([]);
  }

  // Bug #3: toggleLeftSidebar delegates to toggleChatDrawer and closes command palette on open
  closeChatDrawer();
  closeCommandPalette();
  toggleCommandPalette();
  expect(isCommandPaletteOpen()).toBe(true);
  toggleLeftSidebar();
  expect(isCommandPaletteOpen()).toBe(false);
  } finally {
    setActiveProjectSlug(null);
  }
});

test("Canvas References list and Compare Reference modal", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.referencesList": [TEST_STARTER_REFERENCE],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");

  await app.waitFor("References");
  await app.waitFor("Checkout visual benchmark");

  await app.press("id:inspector-refs-toggle");
  expect(app.shows("id:inspector-ref-row-ref-starter-1")).toBe(false);

  await app.press("role:button[+ Add reference]");
  await app.waitFor("id:inspector-ref-row-ref-starter-1");
  await app.waitFor("Reference 2");

  await app.press("id:frame-more-ios-home");
  await app.press("role:button[Compare reference]");
  await app.waitFor("id:compare-reference-modal");
  await app.press("id:compare-choice-trigger");
  await app.press("id:compare-choice-frame:web-page");
  await app.waitFor("id:compare-choice-trigger >> text:Web page");
  await app.press("role:button[Close]");
  expect(app.texts()).not.toContain("Reference");
});

test("Backspace removes the selected canvas reference", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.referencesList": [TEST_STARTER_REFERENCE],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.drag("id:canvas-ref-header-ref-starter-1", { x: 0, y: 0 });
  await app.waitFor("id:ref-resize-nw-ref-starter-1");
  await app.keyboard.press("Backspace");
  expect(app.shows("id:canvas-ref-ref-starter-1")).toBe(false);
  expect(app.shows("id:frame-header-ios-home")).toBe(true);
});

test("reference resize handles have a screen-sized hit area", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.referencesList": [TEST_STARTER_REFERENCE],
      },
    },
  });
  const corner = "id:ref-resize-se-ref-starter-1";
  await app.press("Starter iOS App");
  await app.drag("id:canvas-ref-header-ref-starter-1", { x: 0, y: 0 });
  await app.waitFor(corner);
  expect(app.layout(corner)?.width).toBe(24);
  expect(app.layout(corner)?.height).toBe(24);
});

test("disk starter project does not show sample references or comments when its records are unavailable", async () => {
  const project = cloneStarterProject().project;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [{ slug: "starter-ios-app", project, projectDir: "/tmp/starter" }],
        "DesignCore.referencesList": null,
        "DesignCore.commentsList": null,
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("id:frame-header-ios-home");
  expect(app.shows("id:canvas-ref-ref-starter-1")).toBe(false);
  expect(app.texts()).not.toContain("Checkout visual benchmark");
  expect(app.requests().some((request) => request.url.includes("references/checkout-benchmark.png"))).toBe(false);
  expect(app.shows("id:comment-pin-c-1")).toBe(false);
});

test("Comment tool switching and pinned comment creation", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");

  await app.press("id:tool-comment");
  await app.waitFor("id:frame-comment-target-ios-home");
  await app.drag("id:frame-comment-target-ios-home", { x: 1, y: 1 });
  await app.waitFor("id:canvas-comment-popover");
  await app.waitFor("New comment");

  await app.type("label:Comment text", "Tighten card padding");
  await app.press("role:button[Post]");
  await app.waitFor("Tighten card padding");

  await app.press("id:tool-select");
});

test("resolved frame and canvas comment pins only appear on the Resolved comments filter", async () => {
  const project = cloneStarterProject().project;
  const comment = { author: "Reviewer", createdAt: "2026-11-25T10:00:00Z", replies: [] };
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [{ slug: "starter-ios-app", project, projectDir: "/tmp/starter" }],
        "DesignCore.commentsList": [
          { ...comment, id: "resolved-frame", frameId: "ios-home", body: "Frame feedback", resolved: true, x: 0.2, y: 0.2 },
          { ...comment, id: "resolved-canvas", frameId: "page:page-1", body: "Canvas feedback", resolved: true, x: 420, y: 80 },
          { ...comment, id: "open-frame", frameId: "ios-home", body: "Open feedback", resolved: false, x: 0.3, y: 0.3 },
        ],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("id:comment-pin-open-frame");
  const framePin = "id:comment-pin-resolved-frame";
  const canvasPin = "id:comment-pin-resolved-canvas";
  const popover = "id:canvas-comment-popover";
  const expectResolvedPinsHidden = () => {
    expect(app.shows(framePin)).toBe(false);
    expect(app.shows(canvasPin)).toBe(false);
  };

  expectResolvedPinsHidden();
  await app.press("role:button[Comments]");
  await app.waitFor("Open feedback");
  expect(app.texts()).not.toContain("Frame feedback");
  expectResolvedPinsHidden();

  await app.press("All (3)");
  await app.waitFor("Frame feedback");
  expectResolvedPinsHidden();
  await app.press("id:comment-select-resolved-frame");
  expect(app.shows(popover)).toBe(false);

  await app.press("Resolved (2)");
  await app.waitFor(framePin);
  await app.waitFor(canvasPin);
  expect(app.shows(popover)).toBe(false);
  await app.press(framePin);
  await app.waitFor(popover);
  await app.press("id:inspector-tab-inspect");
  expectResolvedPinsHidden();
  expect(app.shows(popover)).toBe(false);
  await app.press("role:button[Comments]");
  await app.waitFor(canvasPin);
  expect(app.shows(popover)).toBe(false);
  await app.press(canvasPin);
  await app.waitFor(popover);

  await app.press("Open (1)");
  expectResolvedPinsHidden();
  expect(app.shows(popover)).toBe(false);
  await app.press("id:comment-pin-open-frame");
  await app.waitFor(popover);
  await app.press("role:button[Resolve comment]");
  expect(app.shows("id:comment-pin-open-frame")).toBe(false);
  expect(app.shows(popover)).toBe(false);
  await app.press("Resolved (3)");
  await app.waitFor("id:comment-pin-open-frame");
  expect(app.shows(popover)).toBe(false);
});

test("File drop image reference import validates extensions and adds canvas reference", async () => {
  const rejected = importCanvasReferenceFile(
    "starter-ios-app",
    "/tmp/lane-test/notes.txt",
    "page-1",
    40,
    80,
  );
  expect(rejected).toBe(null);

  const imported = importCanvasReferenceFile(
    "starter-ios-app",
    "/tmp/lane-test/hero-benchmark.png",
    "page-1",
    120,
    64,
  );
  expect(imported?.title).toBe("hero benchmark");
  expect(imported?.x).toBe(120);
  expect(imported?.y).toBe(64);
  expect(
    referencesForProject("starter-ios-app").some((r) => r.id === imported?.id),
  ).toBe(true);
});

test("a dropped image with no local path keeps its file contents", async () => {
  const file = new File([Uint8Array.of(1, 2, 3)], "Canvas capture", { type: "image/png" });
  const imported = await importCanvasReferenceImage("drop-test", file, "page-1", 120, 64);
  expect(imported?.title).toBe("Canvas capture");
  expect(imported?.src).toBe("data:image/png;base64,AQID");
  expect(referencesForProject("drop-test")[0]).toEqual(imported);
});

test("comment inline edit and reply add/edit/delete work end-to-end", async () => {
  addComment("starter-ios-app", "ios-home", "Initial feedback");
  const initial = commentsForProject("starter-ios-app");
  expect(initial.length).toBeGreaterThan(0);
  const cid = initial[0].id;
  try {
    editComment("starter-ios-app", cid, "Edited feedback");
    expect(commentsForProject("starter-ios-app")[0].body).toBe("Edited feedback");

    addCommentReply("starter-ios-app", cid, "First reply");
    const withReply = commentsForProject("starter-ios-app")[0];
    expect((withReply.replies ?? []).length).toBe(1);
    const firstReply = must(withReply.replies?.[0], "first comment reply");
    const rid = firstReply.id;
    expect(firstReply.body).toBe("First reply");

    editCommentReply("starter-ios-app", cid, rid, "Edited reply");
    const editedReply = must(
      commentsForProject("starter-ios-app")[0].replies?.[0],
      "edited comment reply",
    );
    expect(editedReply.body).toBe("Edited reply");

    deleteCommentReply("starter-ios-app", cid, rid);
    expect((commentsForProject("starter-ios-app")[0].replies ?? []).length).toBe(0);
  } finally {
    deleteComment("starter-ios-app", cid);
  }
});

test("workspace inspector keeps layer data separate when projects reuse frame IDs", async () => {
  const project = cloneStarterProject().project;
  const app = await open("../e2e/headless-frame-bridge.ts", {
    ...DESKTOP_OPTS,
    host: {},
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [
          { slug: "starter-ios-app", project, projectDir: "/tmp/starter" },
          {
            slug: "second-project",
            project: { ...project, name: "Second project" },
            projectDir: "/tmp/second-project",
          },
        ],
      },
    },
  });
  const sendFirstProjectLayers = (label: string) => app.host.send("frame-message", JSON.stringify({
    type: "design:layers",
    layers: [{ selector: "main", tag: "main", label, depth: 0, childCount: 0 }],
  }));
  const tree = "id:inspector-layer-tree";
  await app.press("Starter iOS App");
  await sendFirstProjectLayers("First project layer");
  await app.waitFor(`${tree} >> text:First project layer`);

  await app.press("role:button[Projects]");
  await app.press("Second project");
  await app.waitFor(`${tree} >> text:iOS home`);
  expect(app.shows(`${tree} >> text:First project layer`)).toBe(false);
  await sendFirstProjectLayers("Updated first project layer");
  expect(app.shows(`${tree} >> text:Updated first project layer`)).toBe(false);

  await app.press("role:button[Projects]");
  await app.press("id:launcher-project-row-starter-ios-app >> role:button[Starter iOS App]");
  await app.waitFor(`${tree} >> text:Updated first project layer`);
});

test("workspace inspector stays in place while the next layer resolves", async () => {
  const app = await open("../e2e/headless-frame-bridge.ts", { ...DESKTOP_OPTS, host: {} });
  await app.press("Starter iOS App");
  await app.host.send("frame-message", JSON.stringify({
    type: "design:layers",
    layers: [
      { selector: "h1", tag: "h1", label: "Heading layer", depth: 0, childCount: 0 },
      { selector: "button", tag: "button", label: "Button layer", depth: 0, childCount: 0 },
    ],
  }));
  const pick = (tagName: string, width: number) => JSON.stringify({
    type: "design:picked",
    elements: [{
      tagName, selector: tagName, text: tagName,
      rect: { x: 20, y: 50, width, height: 40 }, styles: {},
    }],
  });
  const layout = "id:inspector-section-layout";
  await app.host.send("frame-message", pick("h1", 100));
  await app.waitFor(layout);
  const top = app.layout(layout)?.y;
  await app.press("id:inspector-layer-tree >> text:Button layer");
  expect(app.shows(layout)).toBe(true);
  expect(app.shows("label:Frame title")).toBe(false);
  expect(app.layout(layout)?.y).toBe(top);
  await app.keyboard.press("Backspace");
  expect(app.shows("id:frame-header-ios-home")).toBe(true);
  await app.host.send("capture-canvas-selection", null);
  await app.host.send("canvas-message", pick("button", 120));
  await app.waitFor("id:element-inspector >> text:button");
  expect(app.layout(layout)?.y).toBe(top);

  await app.press("id:inspector-layer-tree >> text:Heading layer");
  await app.host.send("capture-canvas-selection", null);
  await app.host.send("canvas-message", JSON.stringify({ type: "design:picked", elements: [] }));
  await app.waitFor("label:Frame title");
});

test("a delayed element pick leaves the newer frame selection in place", async () => {
  const app = await open("../e2e/headless-frame-bridge.ts", { ...DESKTOP_OPTS, host: {} });
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  const pick = JSON.stringify({
    type: "design:picked",
    elements: [{
      tagName: "button", selector: "button.checkout", text: "Checkout",
      rect: { x: 20, y: 50, width: 100, height: 40 }, styles: {},
    }],
  });
  await app.host.send("canvas-message", pick);
  await app.waitFor("id:element-inspector");
  await app.host.send("capture-canvas-selection", null);
  await app.press("id:frame-header-web-page");
  await app.host.send("canvas-message", pick);
  expect(app.shows("id:element-inspector")).toBe(false);
  expect(app.value("label:Frame title")).toBe("Web page");
  await app.press("id:frame-header-ios-home");
  await app.host.send("canvas-message", pick);
  expect(app.shows("id:element-inspector")).toBe(false);
  await app.host.send("capture-canvas-selection", null);
  await app.host.send("canvas-message", pick);
  await app.waitFor("id:element-inspector");
});

test("element delete clears the inspector and Undo restores the project checkpoint", async () => {
  const project = cloneStarterProject().project;
  const app = await open("../e2e/headless-frame-bridge.ts", {
    ...DESKTOP_OPTS,
    host: {},
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [{ slug: "starter-ios-app", project, projectDir: "/tmp/starter" }],
        "DesignCore.canUndo": true,
        "DesignCore.restoreProject": project,
      },
    },
  });
  await app.press("Starter iOS App");
  await app.host.send("frame-message", JSON.stringify({
    type: "design:picked",
    elements: [{
      tagName: "button",
      selector: "button.checkout",
      text: "Checkout",
      rect: { x: 20, y: 50, width: 100, height: 40 },
      styles: {},
    }],
  }));
  await app.waitFor("id:element-inspector");
  await app.press("id:delete-element");
  expect(app.shows("id:element-inspector")).toBe(false);
  await app.press("role:button[Undo]");
  expect(app.shows("id:workspace-toast")).toBe(false);
  expect(app.value("label:Frame title")).toBe("iOS home");
});

test("ElementInspector toggles border with + / - and edits or removes Blur / FX", async () => {
  const project = cloneStarterProject().project;
  const app = await open("../e2e/headless-frame-bridge.ts", {
    ...DESKTOP_OPTS,
    host: {},
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [{ slug: "starter-ios-app", project, projectDir: "/tmp/starter" }],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.host.send("frame-message", JSON.stringify({
    type: "design:picked",
    elements: [{
      tagName: "div",
      selector: "div.glass-card",
      text: "Glass Card",
      rect: { x: 20, y: 50, width: 280, height: 140 },
      styles: {
        borderWidth: "0px",
        borderColor: "transparent",
        backdropFilter: "blur(22px) saturate(170%)",
        filter: "none",
      },
    }],
  }));
  await app.waitFor("id:element-inspector");

  // Border starts at None with + button; clicking + enables border and swaps to - remove button
  expect(app.shows("id:add-border")).toBe(true);
  expect(app.shows("id:remove-border")).toBe(false);
  await app.press("id:add-border");
  await app.waitFor("id:remove-border");
  expect(app.value("label:Border width")).toBe("1");
  await app.press("id:remove-border");
  await app.waitFor("id:add-border");
  expect(app.shows("id:remove-border")).toBe(false);

  // Blur / FX shows editable trigger; opening popover edits blur while preserving saturate(170%)
  await app.waitFor("id:blur-fx-trigger");
  await app.press("id:blur-fx-trigger");
  await app.waitFor("id:blur-fx-popover");
  await app.press("role:button[Blur 8px]");
  await app.waitFor("id:blur-fx-trigger >> text:blur(8px) saturate(170%)");

  // Dismiss popover and remove Blur / FX with - to restore + button
  await app.keyboard.press("Escape");
  await app.press("id:remove-blur-fx");
  await app.waitFor("id:add-blur-fx");
  expect(app.shows("id:blur-fx-trigger")).toBe(false);
});

test("reference pinning rejects bare IDs and oversized data URIs while preserving cached MCP thumbs", async () => {
  expect(
    resolvePinReferenceSource({ id: "web-section-empty" }),
  ).toBeNull();
  expect(
    resolvePinReferenceSource({
      id: "web-section-big-data",
      thumbnailUrl: `data:image/png;base64,${"A".repeat(5000)}`,
    }),
  ).toBeNull();
  expect(
    resolvePinReferenceSource({
      id: "web-section-cached",
      thumbnailUrl: "/design-thumbs/_mcp/mcp-d642eeda07fb075e.jpg",
    }),
  ).toEqual({
    kind: "asset-url",
    src: "/design-thumbs/_mcp/mcp-d642eeda07fb075e.jpg",
  });
  expect(
    resolvePinReferenceSource({
      id: "web-section-local",
      filePath: "/tmp/cached-mcp.jpg",
    }),
  ).toEqual({
    kind: "local-file",
    path: "/tmp/cached-mcp.jpg",
  });
  expect(isResolvableReferenceSrc("web-section-d5d45b77", "web-section-d5d45b77")).toBe(false);
  expect(referenceAssetUrl("starter-ios-app", "web-section-d5d45b77")).toBeNull();

  // attachReferenceToFrame must never fabricate a bare-ID placeholder canvas reference.
  const beforeCount = referencesForProject("starter-ios-app").length;
  attachReferenceToFrame("starter-ios-app", "ios-home", "web-section-no-img", {
    title: "Cursor: / video section",
  });
  expect(referencesForProject("starter-ios-app").length).toBe(beforeCount);

  // Stale loopback port URLs and root-relative /design-thumbs/ routes must keep their server path.
  const origin = "http://127.0.0.1:41234";
  expect(
    referenceAssetUrl("starter-ios-app", "/design-thumbs/_mcp/mcp-d642eeda07fb075e.jpg", origin),
  ).toBe("http://127.0.0.1:41234/design-thumbs/_mcp/mcp-d642eeda07fb075e.jpg");
  expect(
    referenceAssetUrl(
      "starter-ios-app",
      "http://127.0.0.1:59999/design-thumbs/_mcp/mcp-d642eeda07fb075e.jpg",
      origin,
    ),
  ).toBe("http://127.0.0.1:41234/design-thumbs/_mcp/mcp-d642eeda07fb075e.jpg");
});

test("multi-element selection deduplicates, batch-patches styles, and History icon is registered", async () => {
  expect(Array.isArray(HUGEICONS_DATA.History)).toBe(true);
  expect(HUGEICONS_DATA.History.length).toBeGreaterThanOrEqual(2);

  const elA = {
    tagName: "h1",
    selector: "body > main:nth-of-type(1) > h1:nth-of-type(1)",
    text: "Heading",
    rect: { x: 20, y: 20, width: 200, height: 32 },
    styles: { color: "rgb(0, 0, 0)", opacity: "1", borderRadius: "0px" },
  };
  const elB = {
    tagName: "p",
    selector: "body > main:nth-of-type(1) > p:nth-of-type(1)",
    text: "Subtitle",
    rect: { x: 20, y: 64, width: 240, height: 22 },
    styles: { color: "rgb(100, 100, 100)", opacity: "1", borderRadius: "0px" },
  };

  setPickedElements([elA, elB, elA]);
  expect(pickedElements().map((e) => e.selector)).toEqual([elA.selector, elB.selector]);
  expect(currentPickedElement()?.selector).toBe(elA.selector);

  updatePickedElementStyles({ opacity: "0.5", borderRadius: "12px" });
  expect(pickedElements().every((e) => e.styles.opacity === "0.5" && e.styles.borderRadius === "12px")).toBe(true);

  handleWebViewBridgeMessage(
    "starter-ios-app",
    JSON.stringify({
      type: "design:element-edit",
      prop: "delete",
      selector: elA.selector,
      html: "<!doctype html><html><body><main></main></body></html>",
    }),
    "ios-home",
  );
  setPickedElement(null);
  expect(pickedElements()).toEqual([]);
});

test("multi-element selection renders count in ElementInspector and chips in ChatDrawer", async () => {
  const app = await open("../e2e/headless-frame-bridge.ts", { ...DESKTOP_OPTS, host: {} });
  await app.press("Starter iOS App");
  await app.host.send("frame-message", JSON.stringify({
    type: "design:layers",
    layers: [
      { selector: "h1", tag: "h1", label: "Heading layer", depth: 0, childCount: 0 },
      { selector: "button", tag: "button", label: "Button layer", depth: 0, childCount: 0 },
    ],
  }));
  await app.host.send("frame-message", JSON.stringify({
    type: "design:picked",
    elements: [
      {
        tagName: "h1",
        selector: "h1",
        text: "Welcome",
        rect: { x: 20, y: 20, width: 200, height: 32 },
        styles: {},
      },
      {
        tagName: "button",
        selector: "button",
        text: "Continue",
        rect: { x: 20, y: 80, width: 160, height: 44 },
        styles: {},
      },
    ],
  }));
  await app.waitFor("id:element-inspector >> text:2 elements");
  await app.waitFor("text:h1 · Welcome · iOS home");
  await app.waitFor("text:button · Continue · iOS home");
  // Shift-clicking a layer row in the Inspector keeps the active selection without resetting to Frame
  await app.keyboard.down("shift");
  await app.press("id:inspector-layer-tree >> text:Button layer");
  await app.keyboard.up("shift");
  expect(app.shows("id:element-inspector")).toBe(true);
});

test("computePasteOrigin duplicates into nearest open space instead of far right", () => {
  // 5 tall frames side-by-side at x = 0, 1520, 3040, 4560, 6080
  const row = [0, 1, 2, 3, 4].map((i) => ({ x: i * 1520, y: 0, width: 1440, height: 5400 }));
  // Duplicating leftmost frame (row[0]) should place immediately to its LEFT, not past row[4]!
  const leftDup = computePasteOrigin([row[0]], row);
  expect(leftDup.x).toBeLessThan(0);
  expect(leftDup.y).toBe(0);

  // Duplicating rightmost frame (row[4]) should still place immediately to its RIGHT.
  const rightDup = computePasteOrigin([row[4]], row);
  expect(rightDup.x).toBeGreaterThan(row[4].x + row[4].width);
  expect(rightDup.y).toBe(0);

  // Duplicating a middle desktop frame (1440x900) in a 5-frame row should place directly BELOW.
  const desktopRow = [0, 1, 2, 3, 4].map((i) => ({ x: i * 1520, y: 0, width: 1440, height: 900 }));
  const midDup = computePasteOrigin([desktopRow[2]], desktopRow);
  expect(midDup.x).toBe(desktopRow[2].x);
  expect(midDup.y).toBeGreaterThan(desktopRow[2].y + desktopRow[2].height);
});

test("showToast strips nested Error prefixes and WebView forwards undo/redo/duplicate", () => {
  showToast("History blocked: Error: Undo newer changes first", "error");
  expect(currentToast()?.message).toBe("History blocked: Undo newer changes first");
  dismissToast();

  setActiveProjectSlug("starter-ios-app");
  let undoCount = 0;
  let redoCount = 0;
  let dupCount = 0;
  let blurCount = 0;
  const source = {
    kind: "canvas" as const,
    deleteElement: () => {},
    didSaveEdit: () => {},
    onUndo: () => { undoCount += 1; },
    onRedo: () => { redoCount += 1; },
    onDuplicate: () => { dupCount += 1; },
    onInlineEditEnd: () => { blurCount += 1; },
  };
  try {
    handleWebViewBridgeMessage("starter-ios-app", JSON.stringify({ type: "design:undo" }), undefined, source);
    handleWebViewBridgeMessage("starter-ios-app", JSON.stringify({ type: "design:redo" }), undefined, source);
    handleWebViewBridgeMessage("starter-ios-app", JSON.stringify({ type: "design:duplicate" }), undefined, source);
    handleWebViewBridgeMessage("starter-ios-app", JSON.stringify({ type: "design:inline-edit", active: false }), undefined, source);
    expect(undoCount).toBe(1);
    expect(redoCount).toBe(1);
    expect(dupCount).toBe(1);
    expect(blurCount).toBe(1);
  } finally {
    setActiveProjectSlug(null);
  }
});

test("estimateLayerRowOffsetY computes exact off-screen layer offsets across expanded frames", () => {
  const starter = cloneStarterProject();
  const frames = starter.project.frames;
  const f0 = must(frames[0], "first frame");
  const f1 = must(frames[1], "second frame");
  const slug = "layer-offset-test";
  seedProjectInMemory({ ...starter, slug, source: "sample" });
  setActiveProjectSlug(slug);
  try {
    setActiveFrameId(f0.id);
    setFrameLayers(slug, f0.id, [
      { selector: "#sec-a", parentSelector: null, tag: "section", label: "section · #sec-a", depth: 0, childCount: 2, hasChildren: true },
      { selector: "#sec-a > p:nth-of-type(1)", parentSelector: "#sec-a", tag: "p", label: "p · a1", depth: 1, childCount: 0 },
      { selector: "#sec-a > p:nth-of-type(2)", parentSelector: "#sec-a", tag: "p", label: "p · a2", depth: 1, childCount: 0 },
      { selector: "#sec-b", parentSelector: null, tag: "section", label: "section · #sec-b", depth: 0, childCount: 1, hasChildren: true },
      { selector: "#sec-b > div:nth-of-type(1)", parentSelector: "#sec-b", tag: "div", label: "div · wrap", depth: 1, childCount: 1, hasChildren: true },
      { selector: "#sec-b > div:nth-of-type(1) > p:nth-of-type(1)", parentSelector: "#sec-b > div:nth-of-type(1)", tag: "p", label: "p · target", depth: 2, childCount: 0 },
    ]);
    // All 6 rows are visible because depth < 2 containers auto-expand.
    // Header offset = 34; f0 header at 34; f0 layer[5] at 34 + 30 + 5*30 = 214.
    expect(estimateLayerRowOffsetY(slug, frames, f0.id, null, false, {})).toBe(34);
    expect(estimateLayerRowOffsetY(slug, frames, f0.id, "#sec-b > div:nth-of-type(1) > p:nth-of-type(1)", false, {})).toBe(214);
    // f1 starts right after f0 header (30) + 6 layer rows (180) = 34 + 210 = 244.
    expect(estimateLayerRowOffsetY(slug, frames, f1.id, null, false, {})).toBe(244);
    // With a pagination cap of 4 on f0, 4 rows (120) + "Show more" button (26) precede f1 -> 34 + 30 + 120 + 26 = 210.
    expect(estimateLayerRowOffsetY(slug, frames, f1.id, null, false, { [f0.id]: 4 })).toBe(210);
    // Collapsing #sec-a hides its 2 children, shifting the target layer up by 60px (214 -> 154).
    toggleLayerExpanded(slug, f0.id, "#sec-a");
    expect(estimateLayerRowOffsetY(slug, frames, f0.id, "#sec-b > div:nth-of-type(1) > p:nth-of-type(1)", false, {})).toBe(154);
    expect(estimateLayerRowOffsetY(slug, frames, "missing-frame", null, false, {})).toBeNull();
  } finally {
    setActiveProjectSlug(null);
  }
});

test("inline-edit overlay repositions caret inside target and unselects cleanly on outside click", () => {
  const starter = cloneStarterProject();
  const frame = must(starter.project.frames[0], "frame");
  const el = {
    tagName: "p",
    selector: "#features > p:nth-of-type(1)",
    text: "Click straight into any frame",
    rect: { x: 100, y: 200, width: 400, height: 80 },
    styles: { position: "static" },
  };
  expect(isPointInsidePickedRect(150, 240, el)).toBe(true);
  expect(isPointInsidePickedRect(150, 320, el)).toBe(false);

  const injected: string[] = [];
  let clearCount = 0;
  let webViewFocusCount = 0;
  let viewportFocusCount = 0;
  const camera = createWorkspaceCamera(
    () => "inline-ptr-test:page-1",
    () => computeCanvasBounds([frame], [], [], []),
    () => true,
  );
  camera.focusViewport = () => { viewportFocusCount += 1; };
  const fakeWv = {
    injectJavaScript: (js: string) => { injected.push(js); },
  };

  setActiveFrameId(frame.id);
  setPickedElement(el);
  setDomInlineEditing(true);
  try {
    const ptr = createCanvasPointer({
      slug: "inline-ptr-test",
      camera,
      webViewRefs: { [frame.id]: fakeWv },
      mirrorVectorStage: () => {},
      isTurnBusy: () => false,
      currentTool: () => "select",
      isSpaceHeld: () => false,
      isChromeOn: () => false,
      activeFrameId: () => frame.id,
      selectedFrameIds: () => [frame.id],
      selectedFrameIdSet: () => new Set([frame.id]),
      selectedRefIds: () => [],
      selectedRefIdSet: () => new Set(),
      setSelectedRefIds: () => {},
      toggleRefInSelection: () => {},
      framesById: () => new Map([[frame.id, frame]]),
      pageFrames: () => [frame],
      renderablePageFrames: () => [frame],
      visiblePageReferences: () => [],
      visibleRefById: () => new Map(),
      clearPickedElement: () => { clearCount += 1; setDomInlineEditing(false); setPickedElement(null); },
      finishActiveInlineEdit: () => { setDomInlineEditing(false); },
      isDomInlineEditing,
      focusFrameWebView: () => { webViewFocusCount += 1; },
      pickCanvasElementAt: () => {},
      previewReferenceFullSize: () => {},
      startRenameFrame: () => {},
      isRenamingFrame: () => false,
      dismissTransientUi: () => {},
    });

    // Clicking inside the inline-edited paragraph keeps inline edit active and repositions caret.
    ptr.startFramePickPressDown(frame, { x: 150, y: 240 }, { x: 150, y: 240 }, { platform: false, shift: false });
    expect(webViewFocusCount).toBe(1);
    expect(clearCount).toBe(0);
    expect(isDomInlineEditing()).toBe(true);
    expect(injected.some((js) => js.includes("__laneInlinePointerDown?.(150.0, 240.0, 1)"))).toBe(true);
    ptr.onUp({ triggerClick: true });
    expect(isDomInlineEditing()).toBe(true);

    // Clicking outside the inline-edited paragraph (white space below it) exits editing and unselects cleanly.
    ptr.startFramePickPressDown(frame, { x: 150, y: 340 }, { x: 150, y: 340 }, { platform: false, shift: false });
    expect(clearCount).toBe(1);
    expect(viewportFocusCount).toBe(1);
    expect(isDomInlineEditing()).toBe(false);
    expect(pickedElements()).toEqual([]);
  } finally {
    setDomInlineEditing(false);
    setPickedElement(null);
    setActiveFrameId(null);
  }
});

test("consecutive discrete element edits create separate undo steps while style scrubs coalesce", () => {
  const slug = "discrete-undo-repro";
  const starter = cloneStarterProject();
  const frame = must(starter.project.frames[0], "frame");
  seedProjectInMemory({ ...starter, slug, source: "sample" });
  setActiveProjectSlug(slug);
  setActiveFrameId(frame.id);
  try {
    const htmlWithCount = (count: number) =>
      `<!doctype html><html><body><main>${Array.from({ length: count }, (_, i) => `<p>Item ${i + 1}</p>`).join("")}</main></body></html>`;

    const dispatchEdit = (prop: string, html: string) =>
      handleWebViewBridgeMessage(slug, JSON.stringify({ type: "design:element-edit", prop, html }), frame.id);

    // Seed baseline state, then simulate 3 rapid Cmd+V pastes well inside the 1200ms coalesce window.
    dispatchEdit("text", htmlWithCount(1));
    dispatchEdit("paste", htmlWithCount(2));
    dispatchEdit("paste", htmlWithCount(3));
    dispatchEdit("paste", htmlWithCount(4));

    expect(localFrameHtml(slug, frame)).toBe(htmlWithCount(4));
    expect(undoProject(slug)).toBe(true);
    expect(localFrameHtml(slug, frame)).toBe(htmlWithCount(3));
    expect(undoProject(slug)).toBe(true);
    expect(localFrameHtml(slug, frame)).toBe(htmlWithCount(2));
    expect(undoProject(slug)).toBe(true);
    expect(localFrameHtml(slug, frame)).toBe(htmlWithCount(1));

    // Redo steps back forward one paste at a time.
    expect(redoProject(slug)).toBe(true);
    expect(localFrameHtml(slug, frame)).toBe(htmlWithCount(2));

    // Duplicate, quickAdd, and position edits also undo one step at a time.
    for (const prop of ["duplicate", "quickAdd", "position"]) {
      const a = `<!doctype html><html><body><main><p>${prop}-a</p></main></body></html>`;
      const b = `<!doctype html><html><body><main><p>${prop}-b</p></main></body></html>`;
      dispatchEdit(prop, a);
      dispatchEdit(prop, b);
      expect(undoProject(slug)).toBe(true);
      expect(localFrameHtml(slug, frame)).toBe(a);
    }

    // Continuous style edits on the same property still coalesce into a single undo step.
    const beforeOpacity = localFrameHtml(slug, frame);
    dispatchEdit("opacity", `<!doctype html><html><body><main style="opacity:0.8"></main></body></html>`);
    dispatchEdit("opacity", `<!doctype html><html><body><main style="opacity:0.6"></main></body></html>`);
    dispatchEdit("opacity", `<!doctype html><html><body><main style="opacity:0.4"></main></body></html>`);
    expect(undoProject(slug)).toBe(true);
    expect(localFrameHtml(slug, frame)).toBe(beforeOpacity);
  } finally {
    setActiveFrameId(null);
    setActiveProjectSlug(null);
  }
});

test("isStylesheetOnlyUrlChange distinguishes token-only stylesheet changes from document reloads", () => {
  const base = "http://127.0.0.1:43820/design-files/demo/pages/home.html";
  expect(
    isStylesheetOnlyUrlChange(
      `${base}?v=1111111111111111_aaaaaaaaaaaaaaaa&picker=2&theme=light`,
      `${base}?v=1111111111111111_bbbbbbbbbbbbbbbb&picker=2&theme=light`,
    ),
  ).toBe(true);
  expect(
    isStylesheetOnlyUrlChange(
      `${base}?v=1111111111111111_aaaaaaaaaaaaaaaa&picker=2&theme=light`,
      `${base}?v=2222222222222222_aaaaaaaaaaaaaaaa&picker=2&theme=light`,
    ),
  ).toBe(false);
  expect(
    isStylesheetOnlyUrlChange(
      `${base}?v=1111111111111111_aaaaaaaaaaaaaaaa&picker=2&theme=light`,
      `${base}?v=1111111111111111_aaaaaaaaaaaaaaaa&picker=2&theme=light`,
    ),
  ).toBe(false);
  expect(
    isStylesheetOnlyUrlChange(
      `${base}?v=1111111111111111_aaaaaaaaaaaaaaaa&picker=2&theme=light`,
      `http://127.0.0.1:43820/design-files/demo/pages/other.html?v=1111111111111111_bbbbbbbbbbbbbbbb&picker=2&theme=light`,
    ),
  ).toBe(false);
});
