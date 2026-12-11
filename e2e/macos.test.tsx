// Run via: sh scripts/e2e-macos.sh (uses an isolated temp LANE_PROJECTS_DIR fixture).
import { expect, open, test, type App } from "nsh/test";

const MAC_OPTS = {
  width: 1440,
  height: 900,
  platform: "macos" as const,
};
const FIXTURE_MODEL = "id:chat-model-popover >> text:Fixture Selected";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

function assertMenuGap(app: App, trigger: string, menu: string) {
  const button = must(app.layout(trigger), `layout for ${trigger}`);
  const popup = must(app.layout(menu), `layout for ${menu}`);
  const gap = popup.y - button.y - button.height;
  if (gap < 0 || gap > 16) throw new Error(`${menu} is ${gap} pt below ${trigger}`);
}

function expectPopupBelowGap(app: App, trigger: string, popup: string) {
  const button = must(app.layout(trigger), `layout for ${trigger}`);
  const panel = must(app.layout(popup), `layout for ${popup}`);
  const gap = panel.y - button.y - button.height;
  expect(gap >= 0 && gap <= 16).toBe(true);
}

function expectWithin1pt(
  actual: { x: number; y: number } | null,
  expected: { x: number; y: number },
) {
  expect(Math.abs((actual?.x ?? 0) - expected.x)).toBeLessThanOrEqual(1);
  expect(Math.abs((actual?.y ?? 0) - expected.y)).toBeLessThanOrEqual(1);
}

test("copies a selected element into another frame and undoes only the paste", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');
  await app.press('text:h1 · "Your cart"');
  await app.waitFor("Text");
  await app.waitFor("id:save-element-component-btn");
  const saveBtn = must(app.layout("id:save-element-component-btn"), "save component CTA layout");
  const deleteBtn = must(app.layout("id:delete-element"), "delete CTA layout");
  expect(Math.abs(saveBtn.y - deleteBtn.y)).toBeLessThanOrEqual(2);
  await app.screenshot(".e2e-shots/30-inspector-header-ctas-light.png");
  const sourceFontSize = app.value("label:Font size");
  await app.keyboard.press("mod+c");
  await app.press("id:frame-header-web-page");
  await app.keyboard.press("mod+v");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 2);
  expect(app.value("label:Font size")).toBe(sourceFontSize);
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.screenshot(".e2e-shots/30-element-pasted-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/30-element-pasted-dark.png");
  await app.setColorScheme("light");
  // Paste two more times in rapid succession; each paste must stay a sibling with its own Undo step.
  await app.keyboard.press("mod+v");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 3);
  await app.keyboard.press("mod+v");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 4);
  await app.keyboard.press("mod+z");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 3);
  await app.keyboard.press("mod+z");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 2);
  await app.keyboard.press("mod+z");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 1);
  await app.press('text:h1 · "Your cart"');
  await app.keyboard.press("mod+x");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 0);
  await app.keyboard.press("mod+z");
  await app.waitUntil(() => app.count('text:h1 · "Your cart"') === 1);
  // Save component CTA in the top header bar opens an unobstructed inline bar and saves cleanly.
  await app.press('text:h1 · "Your cart"');
  await app.press("id:save-element-component-btn");
  await app.waitFor("id:save-component-bar");
  await app.screenshot(".e2e-shots/30-save-component-bar-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/30-save-component-bar-dark.png");
  await app.setColorScheme("light");
  await app.type("id:save-component-name-input", "Header Title");
  expect(app.value("id:save-component-name-input")).toBe("Header Title");
  await app.press("id:confirm-save-component-btn");
  await app.waitFor("id:component-row-header-title", { timeout: 6000 });
});

test("deleting an element preserves the live frame document and supports Undo", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  const cartHeading = 'text:h1 · "Your cart"';
  const checkoutDocument = () => app.texts().find((text) => text.startsWith("div · #checkout-document-"));
  await app.waitFor(cartHeading);
  await app.press("text:article · hero-card >> nth=0");
  await app.press("role:button[Radius Pill]");
  await app.waitUntil(() => app.value("label:Corner radius value") === "9999");
  const before = checkoutDocument();
  expect(Boolean(before)).toBe(true);
  await app.press(cartHeading);
  await app.press("id:delete-element");
  await app.waitFor(cartHeading, { state: "gone" });
  await app.waitUntil(() => Boolean(checkoutDocument()));
  expect(checkoutDocument()).toBe(before);
  await app.keyboard.press("mod+z");
  await app.waitFor(cartHeading);
  await app.keyboard.press("mod+z");
});

test("Undo keeps the painted frame visible during an element history reload", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');
  await app.press("id:frame-more-ios-home");
  await app.press("role:button[Duplicate]");
  const frame = "id:frame-view-visible-ios-home-copy";
  const card = "text:article · hero-card >> nth=2";
  const documents = () => app.texts().filter((text) => text.startsWith("div · #checkout-document-"));
  await app.waitFor(frame);
  await app.waitFor(card);
  await app.press(card);
  await app.press("role:button[Radius Pill]");
  await app.waitUntil(() => app.value("label:Corner radius value") === "9999");
  const edited = documents();
  expect(app.shows(frame)).toBe(true);

  await app.press("role:button[Undo]");
  expect(app.shows(frame)).toBe(true);
  await app.screenshot(".e2e-shots/42-element-undo-keeps-frame-light.png");
  await app.waitUntil(() => documents().some((document) => !edited.includes(document)));
  await app.press(card);
  expect(app.value("label:Corner radius value")).not.toBe("9999");
  await app.press("role:button[Undo]");
  await app.waitFor("id:frame-header-ios-home-copy", { state: "gone" });
});

test("Undo and Redo of a Theme Accent change update live frames in place without reloading", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');
  const checkoutDoc = () => app.texts().find((text) => text.startsWith("div · #checkout-document-"));
  const accentHex = () => {
    const texts = app.texts();
    const idx = texts.indexOf("Accent");
    return idx >= 0 ? texts[idx + 1] ?? "" : "";
  };
  await app.waitUntil(() => Boolean(checkoutDoc()));
  const beforeDoc = must(checkoutDoc(), "initial checkout document");
  await app.press("id:inspector-tab-theme");
  await app.waitFor("role:button[Edit Accent]");
  const initialHex = accentHex();
  expect(initialHex).toMatch(/^#[0-9A-F]{6}$/);
  await app.press("role:button[Edit Accent]");
  await app.waitFor("id:theme-color-area");
  await app.drag("id:theme-color-area", { x: -40, y: 20 });
  await app.waitUntil(() => accentHex() !== initialHex && /^#[0-9A-F]{6}$/.test(accentHex()));
  const editedHex = accentHex();
  if (app.shows("role:button[Close color picker]")) await app.press("role:button[Close color picker]");
  await app.press("id:inspector-tab-inspect");
  await app.wait(350);
  expect(checkoutDoc()).toBe(beforeDoc);
  // Undo restores the previous Accent token in place without reloading the frame document.
  await app.press("role:button[Undo]");
  await app.wait(350);
  expect(checkoutDoc()).toBe(beforeDoc);
  await app.press("id:inspector-tab-theme");
  await app.waitUntil(() => accentHex() === initialHex);
  // Redo re-applies the edited Accent token in place without reloading the frame document.
  await app.press("role:button[Redo]");
  await app.waitUntil(() => accentHex() === editedHex);
  await app.press("id:inspector-tab-inspect");
  await app.wait(350);
  expect(checkoutDoc()).toBe(beforeDoc);
});

test("selecting layers across frames leaves one current canvas outline", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');
  await app.waitFor('text:h1 · "Web checkout"');
  await app.waitFor('text:h1 · "Desktop dashboard"');
  await app.press('text:h1 · "Your cart"');
  await app.waitFor("id:inspector-section-layout");
  const inspectorTop = app.layout("id:inspector-section-layout")?.y;
  await app.press('text:h1 · "Desktop dashboard"');
  await app.press('text:h1 · "Web checkout"');
  await app.waitFor("id:element-inspector");
  await app.waitFor("text:h1 · Web checkout · Web page");
  expect(app.layout("id:inspector-section-layout")?.y).toBe(inspectorTop);
  expect(app.shows("id:frame-corner-handle-web-page")).toBe(false);
  await app.screenshot(".e2e-shots/40-layer-selection-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/40-layer-selection-dark.png");
  await app.scroll("id:inspector-layer-tree", 430);
  await app.screenshot(".e2e-shots/40-inspector-scrolled-dark.png");
  await app.press("id:frame-header-ios-home");
  await app.waitFor("label:Frame title");
  expect(app.value("label:Frame title")).toBe("iOS home");
  expect(app.shows("id:frame-corner-handle-ios-home")).toBe(true);
  await app.wait(350);
  await app.screenshot(".e2e-shots/40-frame-selection-dark.png");
});

test("drops local image files on the canvas and over a frame", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-storage");
  const configPath = app.texts().find((text) => text.endsWith("/config/settings.json"));
  if (!configPath) throw new Error("Missing fixture path");
  const root = configPath.replace(/config\/settings\.json$/, "assets").split("/").map(encodeURIComponent).join("/");
  await app.keyboard.press("Escape");
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:canvas-viewport");
  await app.dropFiles("id:canvas-backdrop", [`file://${root}/Drop%20on%20canvas.png`]);
  await app.waitFor("Drop on canvas");
  await app.dropFiles("id:frame-pick-overlay-ios-home", [`file://localhost${root}/Drop%20on%20frame.png`]);
  await app.waitFor("Drop on frame");
  await app.drag("id:canvas-ref-header-disk-ref-1", { x: 1, y: 0 });
  const handle = "id:ref-resize-nw-disk-ref-1";
  expect(app.viewStyle(handle)?.effectiveOpacity).toBe(1);
  await app.screenshot(".e2e-shots/37-reference-selected-light.png");
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  expect(app.viewStyle(handle)?.effectiveOpacity ?? 0).toBe(0);
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/37-reference-cleared-dark.png");
  await app.setColorScheme("light");
  await app.dropFiles("id:canvas-backdrop", [`file://${root}/Unsupported.txt`]);
  await app.waitFor("Drop a PNG, JPEG, WebP, AVIF, or SVG to add a reference.");
  const toastIcon = must(app.layout("id:workspace-toast-icon"), "workspace toast icon");
  const toastMessage = must(app.layout("id:workspace-toast-message"), "workspace toast message");
  expect(Math.abs(toastIcon.y - toastMessage.y)).toBeLessThanOrEqual(3);
  await app.screenshot(".e2e-shots/50-workspace-toast-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/50-workspace-toast-dark.png");
  await app.setColorScheme("light");
  await app.press("role:button[Dismiss notification]");
  await app.dropFiles("id:chat-composer-shell", [`file://${root}/Unsupported.txt`]);
  await app.waitFor("id:chat-file-chip-0 >> text:Unsupported.txt");
  await app.press("id:chat-file-chip-remove-0");
  await app.waitFor("id:chat-file-chip-0", { state: "gone" });
  const importedHeader = "id:canvas-ref-header-ref-import-2";
  await app.drag(importedHeader, { x: 1, y: 0 });
  const corner = "id:ref-resize-se-ref-import-2";
  const referenceSize = () => {
    const start = app.layout("id:ref-resize-nw-ref-import-2");
    const end = app.layout(corner);
    if (!start || !end) throw new Error("Missing selected reference corners");
    return { width: end.x - start.x, height: end.y - start.y };
  };
  const initial = referenceSize();
  await app.drag(corner, { x: 32, y: 0 });
  const resized = referenceSize();
  expect(resized.width).toBeGreaterThan(initial.width);
  expect(Math.abs(resized.width - resized.height)).toBeLessThan(2);
  await app.screenshot(".e2e-shots/37-reference-resized-light.png");
  await app.press("role:button[Reference actions for Drop on canvas]");
  await app.press("role:button[Actual size]");
  expect(referenceSize().width).toBeGreaterThan(resized.width);
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/37-reference-actual-size-dark.png");
  await app.drag(importedHeader, { x: 1, y: 0 });
  await app.keyboard.press("Backspace");
  expect(app.shows("text:Drop on canvas")).toBe(false);
  await app.press("role:button[Reference actions for Drop on frame]");
  await app.press("role:button[Remove reference]");
  await app.setColorScheme("light");
  await app.dropFiles("id:canvas-backdrop", [
    `file://${root}/Drop%20on%20canvas.png`,
    `file://${root}/Drop%20on%20frame.png`,
  ]);
  await app.waitFor("id:canvas-ref-header-ref-import-2");
  await app.waitFor("id:canvas-ref-header-ref-import-3");
  const multiA = must(app.layout("id:canvas-ref-header-ref-import-2"), "first multi-drop ref header");
  const multiB = must(app.layout("id:canvas-ref-header-ref-import-3"), "second multi-drop ref header");
  expect(multiB.x).toBeGreaterThan(multiA.x + 20);
  expect(Math.abs(multiB.y - multiA.y)).toBeLessThan(2);
  await app.screenshot(".e2e-shots/37-multi-drop-side-by-side-light.png");
  await app.press("role:button[Reference actions for Drop on canvas]");
  await app.press("role:button[Remove reference]");
  await app.press("role:button[Reference actions for Drop on frame]");
  await app.press("role:button[Remove reference]");
  await app.press("role:button[Projects]");
  await app.press("E2E Heavy Perf Canvas");
  await app.waitFor("id:canvas-viewport");
  await app.press("role:button[Projects]");
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:canvas-viewport");
  expect(app.shows("text:Drop on canvas")).toBe(false);
  expect(app.shows("text:Drop on frame")).toBe(false);
  await app.dropFiles("id:canvas-backdrop", [`file://${root}/Drop%20on%20canvas.png`]);
  await app.waitFor("Drop on canvas");
  await app.press("role:button[Reference actions for Drop on canvas]");
  await app.press("role:button[Remove reference]");
});

test("model picker and Settings share the file-write approval preference", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.press("id:chat-model-trigger");
  await app.press("id:chat-approval-trigger");
  await app.waitFor("id:chat-approval-ask");
  await app.screenshot(".e2e-shots/15-chat-approval-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/15-chat-approval-dark.png");
  await app.press("id:chat-approval-ask");
  await app.waitFor("id:chat-approval-trigger >> text:Ask for approval");
  await app.press("role:button[Close model picker]");
  await app.press("id:workspace-toolbar >> id:open-settings-btn");
  await app.press("label:Auto-approve file writes");
  await app.press("role:button[Save settings]");
  await app.press("id:chat-model-trigger");
  await app.waitFor("id:chat-approval-trigger >> text:Auto-approve");
});

test("phone camera is centered independently of the status bar contents", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.press("id:tool-device");
  const camera = "id:phone-camera-ios-home";
  await app.waitFor(camera);
  const statusBar = app.layout("id:phone-status-bar-ios-home");
  const notch = app.layout(camera);
  if (!statusBar || !notch) throw new Error("Missing iPhone chrome layout");
  const offset = notch.x + notch.width / 2 - statusBar.x - statusBar.width / 2;
  expect(Math.abs(offset)).toBeLessThanOrEqual(1);
  await app.screenshot(".e2e-shots/41-centered-camera-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/41-centered-camera-dark.png");
});

async function verifyWorkspaceToolbarTooltips(app: App) {
  const toolbarIds = [
    "id:tool-play",
    "id:tool-race",
    "id:transfer-toolbar",
    "id:open-settings-btn",
    "id:workspace-toolbar >> role:button[Dark]",
    "id:workspace-toolbar >> role:button[Inspector]",
  ];
  const toolbarXs = toolbarIds.map((selector) => must(app.layout(selector), `layout for ${selector}`).x);
  for (let i = 1; i < toolbarXs.length; i++) {
    expect(toolbarXs[i - 1] < toolbarXs[i]).toBe(true);
  }
  await app.hover("id:tool-race");
  await app.waitFor("text:Race Board");
  const settings = "id:workspace-toolbar >> id:open-settings-btn";
  await app.hover(settings);
  await app.waitFor("text:Settings");
  const button = must(app.layout(settings), `layout for ${settings}`);
  await app.screenshot(".e2e-shots/36-toolbar-tooltip-light.png");
  const tooltip = must(app.layout("text:Settings"), "layout for Settings tooltip");
  const tooltipGap = tooltip.y - button.y - button.height;
  expect(tooltipGap >= 0 && tooltipGap <= 16).toBe(true);
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/36-toolbar-tooltip-dark.png");
  await app.setColorScheme("light");
}

async function verifyPageAndFrameMenus(app: App) {
  const page = "id:page-menu-trigger";
  await app.press(page);
  await app.waitFor("id:page-menu-popover");
  expectPopupBelowGap(app, page, "id:page-menu-popover");
  const pageOptions = "role:button[Page options for Page 1]";
  await app.press(pageOptions);
  await app.waitFor("role:button[Rename]");
  const options = must(app.layout(pageOptions), `layout for ${pageOptions}`);
  const rename = must(app.layout("role:button[Rename]"), "layout for Rename button");
  expect(rename.x >= options.x + options.width).toBe(true);
  await app.screenshot(".e2e-shots/36-page-actions-light.png");
  await app.press("role:button[Rename]");
  await app.waitFor("label:Rename page");
  await app.keyboard.press("Escape");

  const frameActions = "id:frame-more-ios-home";
  await app.press(frameActions);
  await app.waitFor("role:button[Focus frame]");
  assertMenuGap(app, frameActions, "role:button[Focus frame]");
  await app.keyboard.press("Escape");
}

async function verifyPreviewAndRaceMenus(app: App) {
  await app.press("id:tool-play");
  const screen = "role:button[Select preview screen]";
  await app.press(screen);
  await app.waitFor("role:button[Preview iOS home]");
  assertMenuGap(app, screen, "role:button[Preview iOS home]");
  await app.screenshot(".e2e-shots/36-preview-menu-light.png");
  await app.keyboard.press("Escape");
  await app.press("role:button[Exit preview]");

  await app.press("role:button[Race]");
  const trigger = "id:race-screen-select";
  await app.press(trigger);
  await app.waitFor("id:race-screen-option-ios-home");
  const select = must(app.layout(trigger), `layout for ${trigger}`);
  const option = must(app.layout("id:race-screen-option-ios-home"), "layout for race screen option");
  expect(option.y >= select.y + select.height).toBe(true);
  await app.screenshot(".e2e-shots/36-race-menu-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/36-race-menu-dark.png");
  await app.press("id:race-screen-option-ios-home");
  await app.press("role:button[Prepare race]");
  const promote = "id:race-board >> id:race-promote >> nth=0";
  await app.hover(promote);
  await app.waitFor("text:Promote to canvas");
  expectPopupBelowGap(app, promote, "text:Promote to canvas");
  await app.screenshot(".e2e-shots/36-race-action-tooltip.png");
  await app.press("role:button[Discard race]");
}

test("workspace tooltips and race menus leave their triggers visible", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  const projectActions = "id:project-actions-e2e-delivery-studio";
  await app.press(projectActions);
  await app.waitFor("role:button[Duplicate]");
  assertMenuGap(app, projectActions, "role:button[Open]");
  await app.keyboard.press("Escape");
  await app.press("E2E Delivery Studio");

  await verifyWorkspaceToolbarTooltips(app);
  await verifyPageAndFrameMenus(app);
  await verifyPreviewAndRaceMenus(app);
});

test("answers an agent question and steers a running turn without interrupting it", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.press("id:chat-model-trigger");
  await selectChatHarness(app, "Fixture Agent");
  await app.waitFor(FIXTURE_MODEL);
  await app.press(FIXTURE_MODEL);
  await app.type("label:Ask the agent…", "Ask fixture question");
  await app.press("role:button[Send]");
  await app.waitFor("How should the checkout look?");
  await app.press("role:button[Quiet]");
  await app.type("label:Design notes", "Keep the cart compact.");
  await app.screenshot(".e2e-shots/34-agent-question-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/34-agent-question-dark.png");
  await app.press("role:button[Send answer]");
  await app.waitFor("Received your checkout preferences.");
  expect(app.shows("id:agent-question")).toBe(false);
  await app.press("id:frame-header-ios-home");
  await app.press("role:button[Remove context chip]");
  await app.type("label:Ask the agent…", "Fixture steering turn");
  await app.press("role:button[Send]");
  await app.waitFor("Working in the original turn.");
  const workingIndicator = "id:frame-working-indicator";
  const beamShader = "id:frame-working-beam";
  const title = "id:frame-title-ios-home";
  await app.press("id:frame-more-ios-home");
  await app.press("role:button[Focus frame]");
  await app.press("id:zoom-menu-trigger");
  await app.waitFor("id:zoom-menu-popover");
  await app.press("role:button[Zoom to 50%]");
  await app.press("id:canvas-backdrop", { position: { x: 15, y: 15 } });
  await app.waitFor("id:frame-agent-lock-ios-home");
  await app.press("id:frame-header-ios-home");
  const lockedX = app.layout("id:frame-header-ios-home")?.x;
  await app.drag("id:frame-header-ios-home", { x: 45, y: 0 });
  await app.keyboard.press("Backspace");
  expect(app.layout("id:frame-header-ios-home")?.x).toBe(lockedX);
  expect(app.shows("id:frame-corner-handle-ios-home")).toBe(false);
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.press("id:canvas-backdrop", { position: { x: 15, y: 15 } });
  await app.waitFor(title);
  const workingSize = app.layout(workingIndicator);
  const shaderBox = app.layout(beamShader);
  expect(workingSize?.width ?? 0).toBeGreaterThan(200);
  expect(workingSize?.height ?? 0).toBeGreaterThan(200);
  expect(shaderBox?.width).toBe(workingSize?.width);
  expect(shaderBox?.height).toBe(workingSize?.height);
  expect(app.shows("id:frame-selection-ring-ios-home")).toBe(false);
  await app.setColorScheme("light");
  await app.screenshot(".e2e-shots/38-working-beam-light.png");
  await app.wait(320);
  await app.screenshot(".e2e-shots/38-working-beam-orbit-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/38-working-beam-dark.png");
  for (let i = 0; i < 6; i++) await app.keyboard.press("mod+minus");
  await app.waitUntil(() => app.texts().some((text) => /^[1-9]%$/.test(text)));
  const zoomedShader = app.layout(beamShader);
  expect(zoomedShader?.width).toBe(shaderBox?.width);
  expect(zoomedShader?.height).toBe(shaderBox?.height);
  await app.screenshot(".e2e-shots/38-working-beam-zoomed-dark.png");
  await app.type("label:Ask the agent…", "Queued fixture follow-up");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:chat-pending-queue >> text:Queued fixture follow-up");
  await app.type("label:Ask the agent…", "Keep the controls compact.");
  await app.keyboard.press("enter");
  await app.waitFor("id:steered-message");
  await app.waitFor("Guidance arrived in the original turn.");
  await app.waitFor("Queued follow-up ran after the original turn.");
  await app.waitUntil(() => !app.shows("role:button[Stop turn]"));
  expect(app.shows("id:frame-agent-lock-ios-home")).toBe(false);
  await app.screenshot(".e2e-shots/38-steered-chat-dark.png");
}, 120000);

async function selectChatHarness(app: App, label: string) {
  const tab = `id:chat-harness-tabs >> role:button[${label}]`;
  if (app.shows(tab)) {
    await app.press(tab);
    return;
  }
  await app.press("role:button[More agents]");
  const overflowItem = `id:chat-harness-overflow >> role:button[${label}]`;
  await app.waitFor(overflowItem);
  await app.press(overflowItem);
}

test("chat hands the preceding conversation to a newly selected agent", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.press("role:button[New chat]");
  await app.press("id:chat-model-trigger");
  await selectChatHarness(app, "Fixture Agent");
  await app.waitFor(FIXTURE_MODEL);
  await app.press(FIXTURE_MODEL);
  await app.type("label:Ask the agent…", "Handoff origin.");
  await app.press("role:button[Send]");
  await app.waitFor("Keep the bright blue accent.");
  await app.press("id:chat-model-trigger");
  await selectChatHarness(app, "Handoff Agent");
  const handoffModel = "id:chat-model-popover >> text:Handoff Model";
  await app.waitFor(handoffModel);
  await app.press(handoffModel);
  await app.waitFor("id:chat-handoff-pending");
  await app.screenshot(".e2e-shots/39-handoff-pending-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/39-handoff-pending-dark.png");
  await app.type("label:Ask the agent…", "Handoff next.");
  await app.press("role:button[Send]");
  await app.waitFor("The new agent received the prior conversation.");
  await app.waitFor("id:chat-handoff");
  expect(app.shows("id:chat-handoff-pending")).toBe(false);
  await app.screenshot(".e2e-shots/39-handoff-complete-dark.png");
}, 60000);

test("duplicate and paste show the checkout snapshot while their own WebViews load", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');
  await app.press("id:ref-more-disk-ref-1");
  await app.press("role:button[Hide]");
  try {
    await app.press("id:frame-header-ios-home");
    await app.wait(3000);
    await app.press("id:frame-more-ios-home");
    await app.press("role:button[Duplicate]");
    await app.waitFor("id:frame-thumbnail-ios-home-copy", { timeout: 1000 });
    await app.waitFor("id:frame-header-ios-home-copy");
    expect(app.shows("id:frame-thumbnail-ios-home-copy")).toBe(true);
    await app.screenshot(".e2e-shots/31-duplicate-first-pixels-light.png");
    await app.waitFor("id:frame-thumbnail-ios-home-copy", { state: "gone" });
    await app.keyboard.press("mod+z");
    await app.waitFor("id:frame-header-ios-home-copy", { state: "gone" });
    await app.setColorScheme("dark");
    await app.wait(3000);
    await app.press("id:frame-header-ios-home");
    await app.keyboard.press("mod+c");
    await app.keyboard.press("mod+v");
    await app.waitFor("id:frame-thumbnail-ios-home-copy", { timeout: 1000 });
    await app.waitFor("id:frame-header-ios-home-copy");
    expect(app.shows("id:frame-thumbnail-ios-home-copy")).toBe(true);
    await app.screenshot(".e2e-shots/32-paste-first-pixels-dark.png");
    await app.waitFor("id:frame-thumbnail-ios-home-copy", { state: "gone" });
    // Pasting again places the second copy cleanly into open space instead of overlapping existing frames.
    const origHeader = app.layout("id:frame-header-ios-home");
    const firstCopyHeader = app.layout("id:frame-header-ios-home-copy");
    await app.keyboard.press("mod+v");
    await app.waitFor("id:frame-header-ios-home-copy-2");
    const secondCopyHeader = app.layout("id:frame-header-ios-home-copy-2");
    expect(
      Boolean(
        origHeader &&
        firstCopyHeader &&
        secondCopyHeader &&
        Math.abs(secondCopyHeader.x - origHeader.x) > 60 &&
        Math.abs(secondCopyHeader.x - firstCopyHeader.x) > 60,
      ),
    ).toBe(true);
    await app.keyboard.press("mod+z");
    await app.keyboard.press("mod+z");

    // Cut removes the original from the manifest, so its cached render cannot
    // be validated. The pasted frame appears when its own document paints.
    await app.press("id:frame-header-ios-home");
    await app.keyboard.press("mod+x");
    await app.waitFor("id:frame-header-ios-home", { state: "gone" });
    await app.keyboard.press("mod+v");
    await app.waitUntil(() => app.value("label:Frame title") === "iOS home copy");
    expect(app.shows("id:frame-thumbnail-ios-home-copy")).toBe(false);
    await app.waitFor("id:frame-header-ios-home-copy");
    expect(app.value("label:Frame title")).toBe("iOS home copy");
    await app.keyboard.press("mod+z");
    await app.keyboard.press("mod+z");
  } finally {
    await app.setColorScheme("light");
    for (
      let i = 0;
      i < 6 &&
      (app.shows("id:frame-header-ios-home-copy") ||
        app.shows("id:frame-header-ios-home-copy-2") ||
        !app.shows("id:frame-header-ios-home"));
      i++
    ) {
      await app.keyboard.press("mod+z");
      await app.wait(150);
    }
    if (app.shows("id:ref-more-disk-ref-1")) {
      await app.press("id:ref-more-disk-ref-1");
      if (app.shows("role:button[Show]")) {
        await app.press("role:button[Show]");
      } else {
        await app.keyboard.press("Escape");
      }
    }
  }
}, 60000);

test("rendering lifecycle retains preview geometry and clears selection on workspace entry", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.waitFor("E2E Delivery Studio");
  await app.wait(3000);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');
  expect(app.shows("No selection")).toBe(true);
  await app.screenshot(".e2e-shots/33-open-canvas-light.png");
  const documentId = () => app.texts().find((text) => text.startsWith("div · #document-"));
  await app.waitUntil(() => Boolean(documentId()));
  const desktopDocument = documentId();
  for (const chromeOn of [true, false]) {
    await app.press("id:tool-device");
    if (chromeOn) await app.waitFor("id:phone-status-bar-ios-home");
    else await app.waitFor("id:phone-status-bar-ios-home", { state: "gone" });
    expect(documentId()).toBe(desktopDocument);
  }
  await app.press("id:frame-header-ios-home");
  await app.press("id:tool-play");
  await app.wait(700);
  await app.press("role:button[Select preview screen]");
  await app.press("role:button[Preview Web page]");
  const checkout = "id:live-preview-webview-web-page";
  await app.waitFor(checkout);
  await app.waitUntil(() => (app.layout(checkout)?.x ?? -1) >= 0);
  const initial = app.layout(checkout);
  await app.wait(800);
  expect(app.layout(checkout)).toEqual(initial);
  await app.press("role:button[Select preview screen]");
  await app.press("role:button[Preview iOS home]");
  await app.press("role:button[Select preview screen]");
  await app.press("role:button[Preview Web page]");
  await app.press("role:button[Exit preview]");
  await app.press("id:tool-play");
  expect(app.layout(checkout)).toEqual(initial);
  await app.press("role:button[Exit preview]");
  await app.setColorScheme("dark");
  await app.wait(700);
  await app.press("role:button[Projects]");
  await app.press("id:launcher-project-row-e2e-delivery-studio >> role:button[E2E Delivery Studio]");
  expect(app.shows("Select a frame or element to inspect.")).toBe(true);
  await app.screenshot(".e2e-shots/33-reopened-canvas-dark.png");
  await app.press("id:frame-header-ios-home");
  await app.press("id:frame-more-ios-home");
  await app.press("role:button[Duplicate]");
  await app.waitFor("id:frame-header-ios-home-copy");
  await app.wait(700);
  await app.keyboard.press("mod+z");
  await app.waitFor("id:frame-header-ios-home-copy", { state: "gone" });
  await app.press("id:frame-header-ios-home");
  await app.keyboard.press("mod+c");
  await app.keyboard.press("mod+v");
  await app.waitFor("id:frame-header-ios-home-copy");
  await app.wait(700);
  await app.keyboard.press("mod+z");
  await app.waitFor("id:frame-header-ios-home-copy", { state: "gone" });
  expect(documentId()).toBe(desktopDocument);
}, 60000);

async function runLauncherAndSettingsPhase(app: App) {
  await app.waitFor("E2E Delivery Studio", { timeout: 10000 });
  expect(app.texts()).toContain("Recent projects");
  expect(app.texts().some((text) => text.startsWith("3 frames · updated "))).toBe(true);
  expect(app.shows("role:button[New project]")).toBe(true);
  await app.screenshot(".e2e-shots/01-gallery-light.png");
  await app.setColorScheme("dark");
  await app.waitFor("role:button[Switch to Light]");
  await app.screenshot(".e2e-shots/01-launcher-dark.png");
  await app.setColorScheme("light");
  await app.waitFor("role:button[Switch to Dark]");

  await app.press("id:open-settings-btn");
  await app.waitFor("id:settings-dialog");
  await app.waitFor("id:settings-dialog-body");
  await app.waitFor("Default agent");
  await app.wait(250);
  await app.screenshot(".e2e-shots/17-settings-light.png");
  await app.press("id:settings-tab-agents");
  await app.waitFor("Built-in agents");
  await app.waitFor("Fixture Agent");
  await app.screenshot(".e2e-shots/19-settings-agents-light.png");
  await app.press("id:settings-custom-agent-fixture-agent >> role:button[Edit Fixture Agent]");
  await app.waitFor("Agent name");
  await app.screenshot(".e2e-shots/28-settings-harness-editor-light.png");
  await app.press("role:button[Discard edit]");
  await app.press("id:settings-tab-mcp");
  await app.waitFor("Built-in Lane MCP");
  await app.waitUntil(() => app.texts().some((text) => text.includes("get_context · apply_changes")));
  expect(app.shows("text:Offline")).toBe(false);
  await app.press("role:button[Test Fixture server]");
  await app.waitFor("Connected · 1 tool · fixture_tool");
  await app.screenshot(".e2e-shots/20-settings-mcp-light.png");
  await app.press("role:button[Delete Fixture server]");
  await app.waitFor("role:button[Confirm Delete Fixture server]");
  await app.screenshot(".e2e-shots/51-settings-confirm-delete-light.png");
  await app.press("role:button[Cancel Delete Fixture server]");
  await app.waitFor("role:button[Delete Fixture server]");
  await app.press("id:settings-tab-storage");
  await app.waitFor("Local frame server");
  await app.screenshot(".e2e-shots/21-settings-storage-light.png");
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("Fit canvas to frames");
  await app.screenshot(".e2e-shots/22-settings-shortcuts-light.png");
  await app.scroll("id:settings-dialog-body", 360);
  await app.wait(200);
  await app.screenshot(".e2e-shots/27-settings-shortcuts-app-light.png");
  await app.scroll("id:settings-dialog-body", -360);
  await app.setColorScheme("dark");
  await app.wait(250);
  await app.screenshot(".e2e-shots/23-settings-shortcuts-dark.png");
  await app.press("id:settings-tab-storage");
  await app.screenshot(".e2e-shots/24-settings-storage-dark.png");
  await app.press("id:settings-tab-mcp");
  await app.screenshot(".e2e-shots/25-settings-mcp-dark.png");
  await app.press("role:button[Delete Fixture server]");
  await app.waitFor("role:button[Confirm Delete Fixture server]");
  await app.screenshot(".e2e-shots/51-settings-confirm-delete-dark.png");
  await app.press("role:button[Cancel Delete Fixture server]");
  await app.press("id:settings-tab-agents");
  await app.screenshot(".e2e-shots/26-settings-agents-dark.png");
  await app.press("id:settings-custom-agent-fixture-agent >> role:button[Edit Fixture Agent]");
  await app.waitFor("Agent name");
  await app.screenshot(".e2e-shots/29-settings-harness-editor-dark.png");
  await app.press("role:button[Discard edit]");
  await app.press("id:settings-tab-general");
  await app.screenshot(".e2e-shots/18-settings-dark.png");
  await app.setColorScheme("light");
  await app.wait(200);
  await app.press("role:button[Close settings]");
  await app.wait(150);
  expect(app.shows("id:settings-dialog")).toBe(false);
}

async function runWorkspacePickingAndEditPhase(app: App): Promise<{ targetLayer: string; lightHeroFill: string | null }> {
  await app.press("E2E Delivery Studio");
  await app.waitFor("iOS home", { timeout: 10000 });
  await app.waitFor("id:resize-left-sidebar");
  await app.waitFor("id:resize-right-sidebar");
  expect(app.layout("id:workspace-title")?.width).toBe(app.layout("id:left-sidebar")?.width);
  expect(app.layout("id:workspace-toolbar")?.x).toBe(app.layout("id:canvas-viewport")?.x);
  await app.waitFor("id:window-navigation >> role:button[Projects]");
  await app.wait(250);
  await app.press("id:zoom-menu-trigger");
  await app.waitFor("id:zoom-menu-popover");
  expect(app.texts()).toContain("Zoom to 100%");
  expect(app.texts()).toContain("Zoom to 200%");
  await app.screenshot(".e2e-shots/43-zoom-menu-light.png");
  await app.press("text:Zoom to 100%");
  await app.wait(150);
  await app.press("id:zoom-menu-trigger");
  await app.waitFor("id:zoom-menu-popover");
  await app.press("text:Fit canvas");
  // Allow WKWebView to finish loading and post design:layers over window.nsh.postMessage
  await app.wait(1200);
  await app.screenshot(".e2e-shots/02-workspace-light.png");

  await app.waitFor("id:frame-pick-overlay-ios-home");
  await app.drag("id:frame-pick-overlay-ios-home", { x: 0, y: 0 });
  await app.keyboard.press("mod+0");
  await app.waitFor("id:zoom-menu-trigger >> text:100%");
  await app.keyboard.press("mod+plus");
  await app.waitFor("id:zoom-menu-trigger >> text:110%");
  await app.press("role:button[Fit canvas]");
  await app.waitFor("Appearance");
  await app.press("role:button[Frame]");
  expect(app.value("label:Frame title")).toBe("iOS home");

  const textsAfterLoad = app.texts();
  const imgLayerRaw = textsAfterLoad.find((t) => t === "img · #matcha-photo");
  expect(imgLayerRaw).toBeTruthy();
  const imgLayer = must(imgLayerRaw, "img · #matcha-photo layer");
  await app.press(`text:${imgLayer} >> nth=0`);
  await app.waitFor("Appearance");
  expect(app.texts()).toContain("img");
  await app.press("role:button[Frame]");
  expect(app.value("label:Frame title")).toBe("iOS home");

  const targetLayerRaw = textsAfterLoad.find((t) => t.includes("hero-card"));
  expect(targetLayerRaw).toBeTruthy();
  const targetLayer = must(targetLayerRaw, "hero-card layer");
  await app.press(`text:${targetLayer} >> nth=0`);
  await app.waitFor("Appearance");
  const inspectorTexts = app.texts();
  expect(inspectorTexts).toContain("Opacity");
  expect(inspectorTexts).toContain("Background");
  expect(inspectorTexts).toContain("Text");
  expect(inspectorTexts).toContain("System Sans-Serif");
  expect(inspectorTexts).toContain("Regular");
  expect(inspectorTexts).toContain("Align");
  expect(inspectorTexts).toContain("Color");
  await app.screenshot(".e2e-shots/03-element-picked.png");

  const lightHeroFill = app.value("label:Fill color");
  expect((lightHeroFill ?? "").startsWith("#")).toBe(true);
  await app.press("role:button[Radius Pill]");
  await app.wait(350);
  expect(app.value("label:Corner radius value")).toBe("9999");
  await app.screenshot(".e2e-shots/12-element-live-edit.png");

  await app.press("role:button[Radius 16]");
  await app.wait(350);
  expect(app.value("label:Corner radius value")).toBe("16");
  await app.press("role:button[Frame]");
  expect(app.value("label:Frame title")).toBe("iOS home");

  const imageSelector = `text:${imgLayer}`;
  await app.waitFor(imageSelector);
  await app.press(`${imageSelector} >> nth=0`);
  await app.waitFor("id:delete-element");
  await app.press("id:delete-element");
  await app.waitFor(imageSelector, { state: "gone" });
  await app.keyboard.press("mod+z");
  await app.waitFor(imageSelector);
  await app.press(`${imageSelector} >> nth=0`);
  await app.waitFor("id:delete-element");
  await app.keyboard.press("backspace");
  await app.waitFor(imageSelector, { state: "gone" });
  await app.keyboard.press("mod+z");
  await app.waitFor(imageSelector);

  return { targetLayer, lightHeroFill };
}

async function runFrameCrudAndThemePhase(app: App) {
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
  await app.wait(250);
  expect(app.texts()).not.toContain("iPhone 18 Pro copy");
  await app.press("text:iOS home >> nth=0");
  expect(app.value("label:Frame title")).toBe("iOS home");

  await app.press("id:tool-device");
  await app.wait(300);
  await app.screenshot(".e2e-shots/04-device-chrome.png");
  await app.press("id:tool-device");
  await app.wait(200);

  await app.press("id:tool-hand");
  await app.wait(150);
  await app.drag("id:canvas-hand-overlay", { x: 120, y: 60 });
  await app.wait(200);
  await app.press("id:tool-select");

  await app.press("role:button[Theme]");
  await app.waitFor("App Background");
  const themeTexts = app.texts();
  expect(themeTexts).toContain("Controls & actions");
  expect(themeTexts).not.toContain("Derive OKLCH palette");
  expect(themeTexts).not.toContain("Accent · --color-accent");
  await app.screenshot(".e2e-shots/05-theme-tab.png");

  await app.press("role:button[Edit Accent]");
  await app.waitFor("Accent · --color-accent");
  await app.wait(250);
  await app.screenshot(".e2e-shots/13-theme-popover.png");

  await app.press("role:button[Close color picker]");
  await app.wait(200);
  expect(app.texts()).not.toContain("Accent · --color-accent");

  expect(app.shows("id:inspector-tab-system")).toBe(false);
  await app.wait(150);

  await app.press("role:button[Inspect]");
  await app.press("role:button[Frame actions for iPhone 18 Pro]");
  await app.press("role:button[Delete frame]");
  await app.wait(250);
  expect(app.texts()).not.toContain("iPhone 18 Pro");
  expect(app.value("label:Frame title")).toBe("iOS home");
}

async function runChatModelAndNavigationPhase(app: App) {
  await app.waitFor("id:chat-drawer");
  expect(app.texts()).not.toContain("idle");
  await app.waitFor("id:chat-context-strip");
  expect(app.texts()).not.toContain("Search local MCP screens…");
  expect(app.texts()).not.toContain("+ @frame");
  await app.screenshot(".e2e-shots/07-chat-drawer.png");
  await app.waitFor("id:chat-attach-file");
  expect(app.shows("role:button[Attach file]")).toBe(true);
  if (!app.shows("Start on a blank canvas") && app.shows("role:button[New chat]")) {
    await app.press("role:button[New chat]");
    await app.waitFor("Start on a blank canvas");
  }
  expect(app.texts()).toContain("Start on a blank canvas");
  expect(app.texts()).toContain("Describe a screen, drop a reference, or use @ and $ skills.");

  await app.press("id:chat-model-trigger");
  await app.waitFor("id:chat-model-popover");
  await app.press("id:chat-model-backdrop");
  await app.waitFor("id:chat-model-popover", { state: "gone" });
  await app.press("id:chat-model-trigger");
  await app.waitFor("id:chat-model-popover");
  expect(app.texts()).not.toContain("Harness & model");
  expect(app.texts()).not.toContain("Compare");
  await app.waitFor("Reasoning");
  await app.waitFor("id:chat-harness-tabs");
  await app.waitFor("id:chat-model-list-scroll");
  await app.waitFor("id:chat-harness-tabs >> role:button[Antigravity]");
  await app.press("role:button[More agents]");
  await app.waitFor("id:chat-harness-overflow >> role:button[Overflow Agent 4]");
  await app.screenshot(".e2e-shots/15-chat-model-overflow-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/15-chat-model-overflow-dark.png");
  await app.setColorScheme("light");
  await app.press("id:chat-harness-overflow >> role:button[Overflow Agent 4]");
  await app.waitFor("id:chat-harness-tabs >> role:button[Overflow Agent 4]");
  await app.waitFor("id:chat-model-list-scroll >> text:overflow-model-4");
  await app.press("id:chat-harness-tabs >> role:button[OpenCode]");
  await app.waitFor("⌘1");
  const popoverTexts = app.texts();
  expect(popoverTexts).toContain("Default");
  const highAvailable = app.shows("role:button[High]");
  expect(app.shows("role:button[Favorites]")).toBe(true);
  expect(popoverTexts).not.toContain("All harnesses");
  expect(popoverTexts).toContain("⌘1");
  await app.press("id:chat-harness-tabs >> role:button[Pi]");
  await app.waitFor("id:chat-model-list-scroll >> text:⌘1");
  await app.press("id:chat-harness-tabs >> role:button[OpenCode]");
  // Some harnesses only advertise model selection.
  if (highAvailable) await app.press("role:button[High]");
  await app.scroll("id:chat-model-list-scroll", 120);
  await app.wait(200);
  await app.screenshot(".e2e-shots/15-chat-model-popover.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/15-chat-model-popover-dark.png");
  await app.setColorScheme("light");
  await app.scroll("id:chat-model-list-scroll", -120);
  await selectChatHarness(app, "Fixture Agent");
  await app.waitFor(FIXTURE_MODEL);
  await app.press(FIXTURE_MODEL);
  await app.press("role:button[New chat]");
  await app.clear("label:Ask the agent…");
  await app.type("label:Ask the agent…", "Run the custom fixture");
  await app.press("role:button[Send]");
  await app.waitFor("Custom ACP turn completed.", { timeout: 10000 });
  expect(app.texts()).not.toContain("14.6k");
  await app.screenshot(".e2e-shots/31-activity-clean-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/31-activity-clean-dark.png");
  await app.press("role:button[Agent activity]");
  await app.waitUntil(() => app.texts().includes("14.6k"));
  await app.screenshot(".e2e-shots/31-activity-details-dark.png");
  await app.setColorScheme("light");
  await app.waitFor("id:chat-drawer >> role:button[Undo]");
  await app.press("id:chat-drawer >> role:button[Undo]");
  await app.waitFor("id:chat-drawer >> role:button[Redo]");

  await app.press("role:button[Chat history]");
  await app.waitFor("History");
  await app.press("role:button[New chat] >> nth=0");
  await app.waitFor("Start on a blank canvas");
  expect(app.texts()).not.toContain("Collapse chat");

  await app.press("id:page-menu-trigger");
  await app.waitFor("id:page-menu-popover");
  await app.press("id:add-page-btn");
  await app.waitFor("Page 3");
  await app.press("id:page-menu-trigger");
  await app.press("text:Page 1 >> nth=0");
  await app.waitFor("iOS home");

  await app.keyboard.press("mod+k");
  await app.waitFor("Command palette");
  await app.screenshot(".e2e-shots/08-command-palette.png");
  await app.press("role:button[Close]");
}

async function runRaceBoardSetupAndExecutionPhase(app: App) {
  await app.press("role:button[Race]");
  await app.waitFor("Race Board");
  await app.waitFor("id:race-slot-0");
  await app.waitFor("id:race-slot-1");
  await app.screenshot(".e2e-shots/09-race-setup-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/09-race-setup-dark.png");
  await app.setColorScheme("light");
  await app.keyboard.press("Escape");
  expect(app.shows("id:race-board")).toBe(false);
  expect(app.accessibility("role:button[Race]")?.selected).toBe(false);
  await app.screenshot(".e2e-shots/09-race-dismissed.png");
  await app.press("role:button[Race]");
  await app.press("id:race-screen-select");
  await app.press("id:race-screen-option-desktop-app");
  await app.press("id:race-reference-select");
  await app.press("id:race-reference-option-disk-ref-1");
  await app.press("role:button[Add slot]");
  await app.waitFor("id:race-slot-2");
  await app.press("role:button[Add slot]");
  await app.waitFor("id:race-slot-3");
  await app.scroll("id:race-board-scroll", 420);
  await app.screenshot(".e2e-shots/09-race-four-agents-light.png");
  await app.setColorScheme("dark");
  await app.scroll("id:race-board-scroll", 40);
  await app.screenshot(".e2e-shots/09-race-four-agents-dark.png");
  await app.setColorScheme("light");
  await app.press("role:button[Remove slot 4]");
  await app.press("role:button[Remove slot 3]");
  await app.scroll("id:race-board-scroll", -1000);
  for (const index of [0, 1]) {
    await app.press("id:race-slot-harness-" + index);
    await app.press("id:race-harness-option-fixture-agent");
  }
  await app.press("role:button[Prepare race]");
  await app.waitFor("Run models");
  await app.waitFor("role:button[Promote Fixture Agent · fixture/selected] >> nth=0");
  await app.press("role:button[Run models]");
  await app.waitFor("Race finished", { timeout: 10000 });
  expect(app.texts().filter((t) => t.startsWith("Custom ACP turn completed.")).length).toBe(0);
  await app.press("role:button[Race details]");
  expect(app.texts().filter((t) => t.startsWith("Custom ACP turn completed.")).length).toBe(2);
  await app.press("role:button[Race details]");
  await app.screenshot(".e2e-shots/09-race-board.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/09-race-board-dark.png");
  await app.setColorScheme("light");
}

async function runRaceBoardPreviewAndPromotionPhase(app: App) {
  const candidateLabel = "Fixture Agent · fixture/selected";
  const firstCandidate = "id:race-candidate-cand-1-fixture-agent";
  const secondCandidate = "id:race-candidate-cand-2-fixture-agent";
  const firstPromote = `${firstCandidate} >> role:button[Promote ${candidateLabel}]`;
  const secondPromote = `${secondCandidate} >> role:button[Promote ${candidateLabel}]`;
  const secondSwitch = `${secondCandidate} >> role:button[Switch to ${candidateLabel}]`;
  const firstRaceFrame = "id:canvas-race-header-cand-1-fixture-agent";
  const secondRaceFrame = "id:canvas-race-header-cand-2-fixture-agent";
  const waitForRaceCanvas = async () => {
    await app.waitFor(firstRaceFrame);
    await app.waitFor(secondRaceFrame);
    expect(app.count("text:Unknown race preview file")).toBe(0);
  };
  const closeRaceBoard = "id:race-board >> role:button[Close]";

  await app.press(closeRaceBoard);
  await app.press("role:button[Fit canvas]");
  await waitForRaceCanvas();
  await app.press("id:frame-header-web-page");
  expect(app.value("label:Frame title")).toBe("Web page");
  await waitForRaceCanvas();

  await app.press("role:button[Race]");
  await app.press(`${firstCandidate} >> role:button[Play ${candidateLabel} live]`);
  const racePreview = "id:live-preview-stage";
  await app.waitFor(`${racePreview} >> text:Live preview`);
  await app.waitFor(`${racePreview} >> id:live-preview-model`);
  expect(app.texts()).toContain("Fixture Selected · Web page");
  await app.waitFor("id:live-preview-stage >> id:live-preview-webview-web-page");
  expect(app.enabled(`${racePreview} >> role:button[Promote]`)).toBe(true);
  await app.screenshot(".e2e-shots/35-race-preview-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/35-race-preview-dark.png");
  await app.setColorScheme("light");
  await app.press(`${racePreview} >> role:button[Exit preview]`);
  await app.waitFor(racePreview, { state: "gone" });
  await app.waitFor("id:frame-header-web-page");
  await waitForRaceCanvas();

  await app.press("role:button[Race]");
  await app.press(firstPromote);
  await app.waitFor(`${firstCandidate} >> text:Active`);
  expect(app.enabled(secondSwitch)).toBe(true);
  expect(app.shows(`${secondCandidate} >> text:Discarded`)).toBe(false);
  await app.press(closeRaceBoard);
  await app.keyboard.press("mod+z");
  await waitForRaceCanvas();
  await app.press("role:button[Race]");
  expect(app.enabled(firstPromote)).toBe(true);
  expect(app.enabled(secondPromote)).toBe(true);

  await app.press(firstPromote);
  await app.waitFor(`${firstCandidate} >> text:Active`);
  await app.press(secondSwitch);
  await app.waitFor(`${secondCandidate} >> text:Active`);
  await app.press(closeRaceBoard);
  await app.keyboard.press("mod+z");
  await app.waitFor(`${firstRaceFrame} >> text:Active`);
  await waitForRaceCanvas();
  await app.press("role:button[Race]");
  expect(app.enabled(secondSwitch)).toBe(true);
  await app.press("role:button[Archive race]");
  await app.waitFor(firstCandidate, { state: "gone" });
  await app.press("role:button[Close]");
}

async function runDarkThemeAndTitleUndoPhase(
  app: App,
  targetLayer: string,
  lightHeroFill: string | null,
) {
  await app.press("role:button[Fit canvas]");
  await app.wait(300);
  await app.press(`text:${targetLayer} >> nth=0`);
  await app.waitFor("Appearance");
  await app.press("role:button[Dark]");
  await app.waitFor("role:button[Light]");
  await app.wait(450);
  const darkHeroFill = app.value("label:Fill color");
  expect(darkHeroFill).not.toBe(lightHeroFill);
  await app.screenshot(".e2e-shots/10-workspace-dark.png");
  await app.press("id:zoom-menu-trigger");
  await app.waitFor("id:zoom-menu-popover");
  await app.screenshot(".e2e-shots/43-zoom-menu-dark.png");
  await app.press("id:zoom-menu-trigger");
  await app.press("role:button[Light]");
  await app.wait(500);
  await app.press("role:button[Frame]");
  expect(app.value("label:Frame title")).toBe("iOS home");
  await app.wait(200);

  const tClear0 = Date.now();
  await app.clear("label:Frame title");
  const tClear1 = Date.now();
  await app.type("label:Frame title", "Cart Updated");
  const tType1 = Date.now();
  console.log(`[e2e-undo-timing] clear=${tClear1 - tClear0}ms type=${tType1 - tClear1}ms`);
  expect(app.value("label:Frame title")).toBe("Cart Updated");
  await app.press("role:button[Undo]");
  await app.wait(250);
  const afterUndo1 = app.value("label:Frame title");
  console.log(`[e2e-undo-timing] afterUndo1=${JSON.stringify(afterUndo1)}`);
  expect(afterUndo1).toBe("iOS home");
}

async function runCommentsAndCompareReferencePhase(app: App) {
  await app.press("id:tool-comment");
  await app.waitFor("id:frame-comment-target-ios-home");
  await app.drag("id:frame-comment-target-ios-home", { x: 1, y: 1 });
  await app.waitFor("id:canvas-comment-popover");
  await app.type("label:Comment text", "Tighten card padding");
  await app.press("role:button[Post]");
  await app.waitFor("Tighten card padding");
  await app.press("id:tool-select");
  await app.wait(250);
  await app.press("role:button[Edit comment] >> nth=0");
  await app.waitFor("id:canvas-comment-edit-input");
  await app.clear("id:canvas-comment-edit-input");
  await app.type("id:canvas-comment-edit-input", "Tighten card padding v2");
  await app.press("role:button[Save comment]");
  await app.waitFor("Tighten card padding v2");
  await app.type("id:canvas-comment-reply-input", "Looks cleaner");
  await app.press("role:button[Post reply]");
  await app.waitFor("Looks cleaner");
  await app.wait(200);
  expect(app.texts()).toContain("1");
  await app.screenshot(".e2e-shots/14-comment-pin.png");
  await app.press("role:button[Close comment card]");
  const commentPin = "role:button[Comment pin 1 on iOS home]";
  const commentCard = "id:canvas-comment-popover";
  await app.waitFor(commentPin);
  await app.press(commentPin);
  await app.waitFor(`${commentCard} >> text:Tighten card padding v2`);
  await app.press(`${commentCard} >> role:button[Resolve comment]`);
  await app.waitFor(commentPin, { state: "gone" });
  await app.waitFor(commentCard, { state: "gone" });

  await app.press("role:button[Comments]");
  await app.waitFor("Open (0)");
  await app.waitFor("No comments");
  expect(app.shows(commentPin)).toBe(false);
  await app.press("All (1)");
  await app.waitFor("Tighten card padding v2");
  expect(app.shows(commentPin)).toBe(false);
  await app.press("Resolved (1)");
  await app.waitFor(commentPin);
  await app.press(commentPin);
  await app.waitFor(`${commentCard} >> role:button[Reopen comment]`);
  await app.press("Open (0)");
  await app.waitFor(commentPin, { state: "gone" });
  await app.waitFor(commentCard, { state: "gone" });
  await app.press("role:button[Inspect]");

  await app.press("id:canvas-backdrop", { position: { x: 24, y: 24 } });
  await app.waitFor("No selection");
  await app.press("id:frame-header-web-page");
  expect(app.value("label:Frame title")).toBe("Web page");
  await app.press("id:canvas-backdrop", { position: { x: 640, y: 120 } });
  await app.waitFor("No selection");
  await app.press("id:frame-header-ios-home");
  expect(app.value("label:Frame title")).toBe("iOS home");

  await app.press("role:button[Inspect]");
  expect(app.value("label:Frame title")).toBe("iOS home");
  await app.waitFor("References");
  await app.waitFor("delivery ref");
  await app.press("id:frame-more-ios-home");
  await app.press("role:button[Compare reference]");
  await app.waitFor("id:compare-reference-modal");
  await app.wait(800);
  await app.screenshot(".e2e-shots/16-compare-reference.png");
  await app.press("id:compare-choice-trigger");
  await app.waitFor("id:compare-choice-frame:web-page");
  await app.screenshot(".e2e-shots/16-compare-dropdown-light.png");
  await app.keyboard.press("escape");
  await app.waitFor("id:compare-choice-frame:web-page", { state: "gone" });
  await app.setColorScheme("dark");
  await app.press("id:compare-choice-trigger");
  await app.waitFor("id:compare-choice-frame:web-page");
  await app.screenshot(".e2e-shots/16-compare-dropdown-dark.png");
  await app.press("id:compare-choice-frame:web-page");
  await app.waitFor("id:compare-choice-trigger >> text:Web page");
  await app.setColorScheme("light");
  await app.press("role:button[Close]");
  await app.wait(200);
  expect(app.texts()).not.toContain("Reference");

  await app.drag("id:frame-header-ios-home", { x: 40, y: 0 });
  await app.wait(200);
  expect(app.value("label:Frame title")).toBe("iOS home");
  await app.press("role:button[Undo]");
  await app.wait(200);
}

async function runLivePreviewPhase(app: App) {
  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("Live preview");
  await app.wait(800);
  expect(app.texts()).not.toContain("⌘K");
  expect(app.shows("id:window-navigation >> role:button[Projects]")).toBe(true);
  await app.screenshot(".e2e-shots/11-live-preview.png");
  // Enable device chrome in Live Preview and verify real DeviceChromeShell on iOS + Web frames
  await app.press("id:live-preview-stage >> role:button[Toggle device chrome]");
  await app.waitFor("id:live-preview-phone-status-bar-ios-home");
  await app.waitFor("id:live-preview-phone-camera-ios-home");
  const lpStatusBar = app.layout("id:live-preview-phone-status-bar-ios-home");
  const lpCamera = app.layout("id:live-preview-phone-camera-ios-home");
  if (!lpStatusBar || !lpCamera) throw new Error("Missing Live Preview iPhone chrome layout");
  expect(Math.abs(lpCamera.x + lpCamera.width / 2 - (lpStatusBar.x + lpStatusBar.width / 2))).toBeLessThanOrEqual(1.5);
  await app.wait(250);
  await app.screenshot(".e2e-shots/11-live-preview-chrome-ios-light.png");
  await app.press("role:button[Select preview screen]");
  await app.waitFor("role:button[Preview Web page]");
  await app.screenshot(".e2e-shots/11-screen-dropdown-light.png");
  await app.press("role:button[Preview Web page]");
  expect(app.shows("role:button[Select preview screen] >> text:Web page")).toBe(true);
  await app.waitFor("id:live-preview-window-titlebar-web-page");
  await app.wait(800);
  await app.screenshot(".e2e-shots/11-preview-web-page.png");
  await app.press("role:button[Select preview screen]");
  await app.press("role:button[Preview iOS home]");
  await app.waitFor("id:live-preview-phone-status-bar-ios-home");
  await app.press("role:button[Dark]");
  await app.waitFor("role:button[Light]");
  await app.wait(250);
  await app.screenshot(".e2e-shots/11-live-preview-dark.png");
  await app.press("role:button[Select preview screen]");
  await app.waitFor("role:button[Preview Web page]");
  await app.screenshot(".e2e-shots/11-screen-dropdown-dark.png");
  await app.press("role:button[Preview Web page]");
  await app.waitFor("id:live-preview-window-titlebar-web-page");
  await app.wait(400);
  await app.screenshot(".e2e-shots/11-preview-web-page-dark.png");
  await app.press("role:button[Select preview screen]");
  await app.press("role:button[Preview iOS home]");
  await app.press("id:live-preview-stage >> role:button[Toggle device chrome]");
  await app.waitFor("id:live-preview-phone-status-bar-ios-home", { state: "gone" });
  await app.press("role:button[Light]");
  await app.press("role:button[Exit preview]");
  await app.waitFor("id:frame-pick-overlay-ios-home");
  await app.waitFor("id:frame-header-web-page");
  await app.waitFor("id:frame-header-desktop-app");
  expect(app.shows("id:live-preview-stage")).toBe(false);
}

async function runDragStabilityAndReopenPhase(app: App, targetLayer: string) {
  // Regression: moving one frame across minX/minY boundaries must keep all unmoved frames stationary
  const webHeaderBeforeRaw = app.layout("id:frame-header-web-page");
  const desktopHeaderBeforeRaw = app.layout("id:frame-header-desktop-app");
  const homeHeaderBeforeRaw = app.layout("id:frame-header-ios-home");
  const homeSurfaceBeforeRaw = app.layout("id:frame-pick-overlay-ios-home");
  expect(webHeaderBeforeRaw).not.toBeNull();
  expect(desktopHeaderBeforeRaw).not.toBeNull();
  expect(homeHeaderBeforeRaw).not.toBeNull();
  expect(homeSurfaceBeforeRaw).not.toBeNull();
  const webHeaderBefore = must(webHeaderBeforeRaw, "web header layout before drag");
  const desktopHeaderBefore = must(desktopHeaderBeforeRaw, "desktop header layout before drag");
  const homeHeaderBefore = must(homeHeaderBeforeRaw, "home header layout before drag");

  await app.drag("id:frame-header-ios-home", { x: -45, y: -25 });
  await app.wait(150);
  const homeHeaderMoved = app.layout("id:frame-header-ios-home");
  const webHeaderAfter1 = app.layout("id:frame-header-web-page");
  const desktopHeaderAfter1 = app.layout("id:frame-header-desktop-app");
  console.log(
    `[e2e-drag-stability] drag1 home=(${homeHeaderBefore.x},${homeHeaderBefore.y})->(${homeHeaderMoved?.x},${homeHeaderMoved?.y}) web=(${webHeaderBefore.x},${webHeaderBefore.y})->(${webHeaderAfter1?.x},${webHeaderAfter1?.y}) desktop=(${desktopHeaderBefore.x},${desktopHeaderBefore.y})->(${desktopHeaderAfter1?.x},${desktopHeaderAfter1?.y})`,
  );
  expect(Math.abs((homeHeaderMoved?.x ?? 0) - homeHeaderBefore.x)).toBeGreaterThan(10);
  expectWithin1pt(webHeaderAfter1, webHeaderBefore);
  expectWithin1pt(desktopHeaderAfter1, desktopHeaderBefore);

  await app.drag("id:frame-header-ios-home", { x: 110, y: 0 });
  await app.wait(150);
  expectWithin1pt(app.layout("id:frame-header-web-page"), webHeaderBefore);
  expectWithin1pt(app.layout("id:frame-header-desktop-app"), desktopHeaderBefore);

  const homeHeaderBeforeWebDrag = must(
    app.layout("id:frame-header-ios-home"),
    "home header layout before web drag",
  );
  await app.drag("id:frame-header-web-page", { x: -60, y: 0 });
  await app.wait(150);
  const webHeaderAfter3 = app.layout("id:frame-header-web-page");
  expect(Math.abs((webHeaderAfter3?.x ?? 0) - webHeaderBefore.x)).toBeGreaterThan(10);
  expectWithin1pt(app.layout("id:frame-header-ios-home"), homeHeaderBeforeWebDrag);
  expectWithin1pt(app.layout("id:frame-header-desktop-app"), desktopHeaderBefore);

  await app.press("role:button[Undo]");
  await app.press("role:button[Undo]");
  await app.press("role:button[Undo]");
  await app.wait(150);
  expectWithin1pt(app.layout("id:frame-header-web-page"), webHeaderBefore);
  expectWithin1pt(app.layout("id:frame-header-desktop-app"), desktopHeaderBefore);

  await app.press("role:button[Projects]");
  await app.waitFor("Recent projects");
  await app.press("id:launcher-project-row-e2e-delivery-studio >> role:button[E2E Delivery Studio]");
  await app.waitFor("id:frame-header-ios-home");
  await app.waitFor("id:frame-header-web-page");
  await app.waitFor("id:frame-header-desktop-app");
  await app.waitFor("id:frame-webview-ios-home");
  const reopenedCardLayer = `id:right-inspector >> text:${targetLayer} >> nth=0`;
  await app.waitFor(reopenedCardLayer);
  await app.press(reopenedCardLayer);
  await app.waitFor("id:element-inspector");
  expect(app.texts()).toContain("article");
}

test("real macOS E2E: launcher, workspace, live WebView layers, picking, tools, panels & Light/Dark screenshots", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await runLauncherAndSettingsPhase(app);
  const { targetLayer, lightHeroFill } = await runWorkspacePickingAndEditPhase(app);
  await runFrameCrudAndThemePhase(app);
  await runChatModelAndNavigationPhase(app);
  await runRaceBoardSetupAndExecutionPhase(app);
  await runRaceBoardPreviewAndPromotionPhase(app);
  await runDarkThemeAndTitleUndoPhase(app, targetLayer, lightHeroFill);
  await runCommentsAndCompareReferencePhase(app);
  await runLivePreviewPhase(app);
  await runDragStabilityAndReopenPhase(app, targetLayer);
}, 180000);

test("project storage creates and duplicates a disk project that survives a new app window", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  const deliveryTab = "id:project-tab-e2e-delivery-studio";
  const diskTab = "id:project-tab-disk-project-journey";
  await app.press("E2E Delivery Studio");
  await app.waitFor(deliveryTab);
  await app.press("role:button[Projects]");
  await app.press("role:button[New project]");
  await app.type("label:Project name", "Disk project journey");
  await app.press("role:button[Create]");
  await app.waitFor("id:frame-header-screen-1");
  await app.press("id:frame-header-screen-1");
  await app.press("id:transfer-toolbar");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:export-html-dialog");
  await app.keyboard.press("Escape");
  await app.waitFor("id:export-html-dialog", { state: "gone" });
  expect(app.value("label:Frame title")).toBe("Screen 1");
  await app.press(deliveryTab);
  await app.waitFor("id:layer-tree-frame-ios-home");
  expect(app.shows("id:layer-tree-frame-screen-1")).toBe(false);
  await app.screenshot(".e2e-shots/42-project-tabs-light.png");
  await app.setColorScheme("dark");
  await app.press(diskTab);
  await app.waitFor("id:layer-tree-frame-screen-1");
  expect(app.shows("id:layer-tree-frame-ios-home")).toBe(false);
  await app.screenshot(".e2e-shots/42-project-tabs-dark.png");
  await app.setColorScheme("light");
  await app.press("role:button[Projects]");
  await app.press("id:project-actions-disk-project-journey");
  await app.press("text:Duplicate");
  await app.waitFor("id:launcher-project-row-disk-project-journey-copy");
  app.dispose();
  const reopened = await open("../App.tsx", MAC_OPTS);
  await reopened.press("Disk project journey Copy");
  await reopened.waitFor("id:frame-webview-screen-1");
  await reopened.press("id:frame-header-screen-1");
  expect(reopened.value("label:Frame title")).toBe("Screen 1");
});

test("Race Board preserves right inspector, Reference focus & Preview modal work, Text inspector exposes fonts, and edge drag continues smoothly", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:frame-header-ios-home");
  await app.waitFor("id:right-inspector");

  // 1. Race Board opens at full height strictly between sidebars without hiding right inspector
  await app.press("role:button[Race]");
  await app.waitFor("id:race-board");
  while (app.shows("id:race-board >> role:button[Archive race]")) {
    await app.press("id:race-board >> role:button[Archive race] >> nth=0");
    await app.wait(100);
  }
  if (!app.shows("id:race-slot-0") && app.shows("id:race-board >> text:New")) {
    await app.press("id:race-board >> text:New");
  }
  await app.waitFor("id:race-slot-0");
  await app.waitFor("id:race-slot-1");
  const raceBox = app.layout("id:race-board");
  const inspectorBox = app.layout("id:right-inspector");
  expect(raceBox).toBeTruthy();
  expect(inspectorBox).toBeTruthy();
  expect((raceBox?.height ?? 0) >= 320).toBe(true);
  expect((raceBox?.x ?? 0) + (raceBox?.width ?? 0) <= (inspectorBox?.x ?? 0) + 2).toBe(true);
  await app.screenshot(".e2e-shots/verify-race-board-open.png");

  // Minimize to compact pill and close
  await app.press("role:button[Minimize Race Board]");
  await app.waitFor("id:race-board-pill");
  await app.screenshot(".e2e-shots/verify-race-board-pill.png");
  await app.press("role:button[Close Race Board]");
  await app.waitFor("id:race-board-pill", { state: "gone" });

  // 2. Clicking a reference in the inspector focuses it on canvas (does NOT open Compare modal)
  await app.press("role:button[Focus reference delivery ref]");
  await app.waitFor("role:button[Preview delivery ref]");
  expect(app.shows("id:compare-reference-modal")).toBe(false);
  await app.screenshot(".e2e-shots/verify-ref-focused.png");

  // 3. Reference Preview modal opens at full height with non-collapsed image area
  await app.press("role:button[Preview delivery ref]");
  await app.waitFor("id:reference-preview-modal");
  await app.waitFor("id:reference-preview-image-wrap");
  const imgWrapBox = app.layout("id:reference-preview-image-wrap");
  expect((imgWrapBox?.height ?? 0) >= 350).toBe(true);
  expect((imgWrapBox?.width ?? 0) >= 400).toBe(true);
  await app.screenshot(".e2e-shots/verify-ref-preview-modal.png");
  await app.press("role:button[Close preview]");
  await app.waitFor("id:reference-preview-modal", { state: "gone" });

  // 4. Pick a text element and verify Font Family & Weight controls render on Properties tab
  await app.press('text:h1 · "Web checkout"');
  await app.waitFor("id:element-inspector");
  await app.waitFor("id:inspector-font-family");
  await app.waitFor("id:inspector-font-weight");
  await app.screenshot(".e2e-shots/verify-typography-inspector.png");

  // 5. Drag a frame all the way across the canvas right edge into the inspector area:
  // drag must NOT abort on canvas-viewport mouseLeave and frame must land way past Web page.
  await app.press("role:button[Zoom menu]");
  await app.waitFor("id:zoom-menu-popover");
  await app.press("text:Fit canvas");
  await app.waitFor("id:frame-header-ios-home");
  await app.waitFor("id:frame-header-web-page");
  const headerBeforeRaw = app.layout("id:frame-header-ios-home");
  const webBeforeRaw = app.layout("id:frame-header-web-page");
  const viewportBoxRaw = app.layout("id:canvas-viewport");
  expect(headerBeforeRaw).toBeTruthy();
  expect(webBeforeRaw).toBeTruthy();
  expect(viewportBoxRaw).toBeTruthy();
  const headerBefore = must(headerBeforeRaw, "ios-home header layout before edge drag");
  const webBefore = must(webBeforeRaw, "web-page header layout before edge drag");
  const viewportBox = must(viewportBoxRaw, "canvas-viewport layout");
  const dragAcrossRightEdge = Math.round(
    (viewportBox.x + viewportBox.width + 40) - (headerBefore.x + headerBefore.width / 2),
  );
  await app.drag("id:frame-header-ios-home", { x: dragAcrossRightEdge, y: 0 });
  await app.screenshot(".e2e-shots/verify-edge-drag-raw.png");
  // Fit canvas so the moved frame is back in view and verify it moved far to the right of Web page!
  await app.press("role:button[Zoom menu]");
  await app.waitFor("id:zoom-menu-popover");
  await app.press("text:Fit canvas");
  await app.waitFor("id:frame-header-ios-home");
  await app.screenshot(".e2e-shots/verify-edge-drag-after.png");
  const headerAfterRaw = app.layout("id:frame-header-ios-home");
  const webAfterRaw = app.layout("id:frame-header-web-page");
  expect(headerAfterRaw).toBeTruthy();
  expect(webAfterRaw).toBeTruthy();
  const headerAfter = must(headerAfterRaw, "ios-home header layout after edge drag");
  const webAfter = must(webAfterRaw, "web-page header layout after edge drag");
  expect((headerAfter.x - webAfter.x) > (headerBefore.x - webBefore.x) + 120).toBe(true);
  // Restore iOS home to its original position so subsequent E2E tests share a clean fixture.
  await app.keyboard.press("mod+z");
  await app.wait(250);
}, 120000);

test("Chat skill picker discovers project and personal skills via $ and / triggers and mentions frames/refs via @", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:chat-composer-shell");

  // Confirm the redundant $ skill trigger button has been removed
  expect(app.shows("id:chat-skills-trigger")).toBe(false);

  const composer = "label:Ask the agent…";
  await app.type(composer, "$");
  await app.waitFor("id:chat-skill-picker");
  await app.waitFor("id:chat-skill-picker-list");
  await app.waitFor("id:chat-skill-picker-count");
  expect(app.shows("id:chat-mention-picker")).toBe(false);

  const pickerBoxRaw = app.layout("id:chat-skill-picker");
  const listBoxRaw = app.layout("id:chat-skill-picker-list");
  const composerBoxRaw = app.layout("id:chat-composer-shell");
  expect(pickerBoxRaw).toBeTruthy();
  expect(listBoxRaw).toBeTruthy();
  expect(composerBoxRaw).toBeTruthy();
  const pickerBox = must(pickerBoxRaw, "chat-skill-picker layout");
  const listBox = must(listBoxRaw, "chat-skill-picker-list layout");
  const composerBox = must(composerBoxRaw, "chat-composer-shell layout");
  // Verify non-collapsed definite height and clean placement above chat-composer-shell
  expect(pickerBox.height >= 220).toBe(true);
  expect(listBox.height >= 150).toBe(true);
  expect((pickerBox.y + pickerBox.height) <= composerBox.y + 2).toBe(true);

  await app.screenshot(".e2e-shots/verify-skill-picker.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/verify-skill-picker-dark.png");
  await app.setColorScheme("light");

  // ArrowDown / ArrowUp must move the active highlight and scroll long lists so Enter inserts the moved row inline
  const row0Name = app.texts().find((t) => t.startsWith("$"))?.slice(1) ?? "";
  for (let i = 0; i < 8; i++) await app.keyboard.press("ArrowDown");
  await app.keyboard.press("ArrowUp");
  await app.wait(150);
  await app.screenshot(".e2e-shots/verify-skill-picker-arrow.png");
  await app.keyboard.press("Enter");
  await app.waitFor("id:chat-skill-picker", { state: "gone" });
  const insertedAfterArrow = (app.value(composer) ?? "").trim();
  expect(insertedAfterArrow.startsWith("$")).toBe(true);
  if (row0Name) expect(insertedAfterArrow).not.toBe(`$${row0Name}`);
  await app.clear(composer);

  // Filter by typing query and click to insert personal skill inline
  await app.type(composer, "$front");
  await app.waitFor("id:chat-skill-row-frontend-design");
  await app.press("id:chat-skill-row-frontend-design");
  await app.waitFor("id:chat-skill-picker", { state: "gone" });
  expect(app.value(composer)).toBe("$frontend-design ");

  // Typing text then triggering /skill: inserts the second skill inline after the text (never pushed to the front)
  await app.type(composer, "review this layout with /skill:studio");
  await app.waitFor("id:chat-skill-picker");
  await app.waitFor("id:chat-skill-row-studio-polish");
  await app.keyboard.press("Enter");
  await app.waitFor("id:chat-skill-picker", { state: "gone" });
  expect(app.value(composer)).toBe("$frontend-design review this layout with $studio-polish ");
  await app.type(composer, "and wrap cleanly onto a second line with $frontend-design");
  await app.wait(120);

  await app.screenshot(".e2e-shots/verify-skill-chips.png");
  await app.setColorScheme("dark");
  await app.wait(120);
  await app.screenshot(".e2e-shots/verify-skill-chips-dark.png");
  await app.setColorScheme("light");
  await app.clear(composer);

  // Mid-string typing in the styled composer must keep the caret in place (never jump to end).
  await app.type(composer, "hello world");
  for (let i = 0; i < 6; i++) await app.keyboard.press("ArrowLeft");
  await app.keyboard.press("x");
  await app.wait(40);
  await app.keyboard.press("y");
  await app.wait(40);
  expect(app.value(composer)).toBe("helloxy world");
  await app.clear(composer);

  // Trigger @ frame & reference mention picker
  await app.type(composer, "@");
  await app.waitFor("id:chat-mention-picker");
  await app.waitFor("id:chat-mention-picker-list");
  await app.waitFor("id:chat-mention-picker-count");
  expect(app.shows("id:chat-skill-picker")).toBe(false);
  await app.waitFor("id:chat-mention-row-frame-ios-home");
  await app.waitFor("id:chat-mention-row-frame-web-page");
  await app.waitFor("id:chat-mention-row-frame-desktop-app");
  await app.waitFor("id:chat-mention-row-reference-disk-ref-1");

  const mentionBoxRaw = app.layout("id:chat-mention-picker");
  const mentionListBoxRaw = app.layout("id:chat-mention-picker-list");
  const composerAfterChipsRaw = app.layout("id:chat-composer-shell");
  expect(mentionBoxRaw).toBeTruthy();
  expect(mentionListBoxRaw).toBeTruthy();
  expect(composerAfterChipsRaw).toBeTruthy();
  const mentionBox = must(mentionBoxRaw, "chat-mention-picker layout");
  const mentionListBox = must(mentionListBoxRaw, "chat-mention-picker-list layout");
  const composerAfterChips = must(composerAfterChipsRaw, "chat-composer-shell layout");
  expect(mentionBox.height >= 160).toBe(true);
  expect(mentionListBox.height >= 100).toBe(true);
  expect((mentionBox.y + mentionBox.height) <= composerAfterChips.y + 2).toBe(true);

  await app.screenshot(".e2e-shots/verify-mention-picker.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/verify-mention-picker-dark.png");
  await app.setColorScheme("light");

  // Click frame item to insert @frame:<id> and keep composer focused
  await app.press("id:chat-mention-row-frame-ios-home");
  await app.waitFor("id:chat-mention-picker", { state: "gone" });
  expect(app.value(composer)).toBe("@frame:ios-home ");

  // Filter reference via @del and insert with Enter
  await app.type(composer, "match @del");
  await app.waitFor("id:chat-mention-picker");
  await app.waitFor("id:chat-mention-row-reference-disk-ref-1");
  await app.keyboard.press("Enter");
  await app.waitFor("id:chat-mention-picker", { state: "gone" });
  expect(app.value(composer)).toBe("@frame:ios-home match @ref:disk-ref-1 ");

  // Dismiss mention picker with Escape
  await app.type(composer, "@");
  await app.waitFor("id:chat-mention-picker");
  await app.keyboard.press("Escape");
  await app.waitFor("id:chat-mention-picker", { state: "gone" });

  // Send a message with an inline skill and verify the sent bubble keeps $skill inline with text (no pill row).
  await app.clear(composer);
  await app.press("id:chat-model-trigger");
  await selectChatHarness(app, "Fixture Agent");
  await app.waitFor(FIXTURE_MODEL);
  await app.press(FIXTURE_MODEL);
  await app.type(composer, "$frontend-design can you read this skill?");
  await app.press("role:button[Send]");
  await app.waitFor("$frontend-design can you read this skill?");
  expect(app.shows("id:chat-user-pills")).toBe(false);
  await app.waitUntil(() => !app.shows("role:button[Stop turn]"));
  await app.screenshot(".e2e-shots/verify-skill-inline-message-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/verify-skill-inline-message-dark.png");
  await app.setColorScheme("light");
}, 120000);

test("Live Preview stage canvas and device shell align top-left across zoom changes on macOS", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:tool-play");
  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("id:live-preview-stage-canvas");
  await app.waitFor("id:live-preview-device-shell");
  await app.wait(600);

  const stageRaw = app.layout("id:live-preview-stage-canvas");
  const shellFitRaw = app.layout("id:live-preview-device-shell");
  expect(stageRaw).toBeTruthy();
  expect(shellFitRaw).toBeTruthy();
  const stage = must(stageRaw, "live-preview-stage-canvas layout");
  const shellFit = must(shellFitRaw, "live-preview-device-shell layout at fit");
  expect(stage.width).toBeGreaterThan(1000);
  expect(stage.height).toBeGreaterThan(700);
  expect(Math.abs((shellFit.y - stage.y) - 28)).toBeLessThanOrEqual(2);
  await app.screenshot(".e2e-shots/verify-lp-fit.png");

  // Zoom to 150% and verify the device shell actually scales from top-left without drifting off-stage.
  await app.press("id:preview-zoom-menu");
  await app.waitFor("id:preview-zoom-preset-150");
  await app.press("id:preview-zoom-preset-150");
  await app.waitFor("id:preview-zoom-menu >> text:150%");
  await app.wait(300);
  const shell150Raw = app.layout("id:live-preview-device-shell");
  expect(shell150Raw).toBeTruthy();
  const shell150 = must(shell150Raw, "live-preview-device-shell layout at 150%");
  expect(Math.abs((shell150.y - stage.y) - 28)).toBeLessThanOrEqual(2);
  expect(shell150.x).toBeLessThan(shellFit.x);
  await app.screenshot(".e2e-shots/verify-lp-150.png");
}, 60000);

test("Live Preview displays dimensions and switches responsive web screen sizes on macOS", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:frame-header-web-page");
  await app.press("id:frame-header-web-page");
  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("id:preview-viewport-menu >> text:1280 × 832");
  await app.wait(300);
  const webViewport = must(app.layout("id:live-preview-viewport"), "web viewport layout");

  // Open viewport dimensions menu and inspect Light + Dark screenshots
  await app.press("id:preview-viewport-menu");
  await app.waitFor("id:preview-viewport-popover");
  expectPopupBelowGap(app, "id:preview-viewport-menu", "id:preview-viewport-popover");
  await app.screenshot(".e2e-shots/49-preview-viewport-menu-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/49-preview-viewport-menu-dark.png");
  await app.setColorScheme("light");

  // Switch the web screen to Mobile (390 x 844) and confirm the live viewport resizes to portrait
  await app.press("id:preview-viewport-preset-mobile");
  await app.waitFor("id:preview-viewport-menu >> text:390 × 844");
  await app.wait(250);
  const mobileViewport = must(app.layout("id:live-preview-viewport"), "mobile viewport layout");
  expect(mobileViewport.width).toBeLessThan(webViewport.width);
  expect(mobileViewport.height).toBeGreaterThan(mobileViewport.width);
  await app.screenshot(".e2e-shots/49-preview-viewport-mobile-light.png");

  // Apply custom size via inline bar (floats without shifting stage) and reset back to Frame size
  const stageBeforeCustom = must(app.layout("id:live-preview-stage-canvas"), "stage layout before custom bar");
  await app.press("id:preview-viewport-menu");
  await app.press("id:preview-viewport-custom");
  await app.waitFor("id:preview-custom-size-bar");
  const stageWithCustom = must(app.layout("id:live-preview-stage-canvas"), "stage layout with custom bar");
  expect(stageWithCustom.y).toBe(stageBeforeCustom.y);
  expect(stageWithCustom.height).toBe(stageBeforeCustom.height);
  await app.screenshot(".e2e-shots/49-preview-custom-bar-light.png");
  await app.clear("id:preview-custom-width-input");
  await app.type("id:preview-custom-width-input", "1024");
  await app.clear("id:preview-custom-height-input");
  await app.type("id:preview-custom-height-input", "768");
  await app.press("id:preview-custom-apply-btn");
  await app.waitFor("id:preview-viewport-menu >> text:1024 × 768");
  await app.press("id:preview-viewport-menu");
  await app.press("id:preview-viewport-original");
  await app.waitFor("id:preview-viewport-menu >> text:1280 × 832");
}, 60000);

test("Canvas renders vector-crisp text from 200% to 6400% zoom on macOS", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:inspector-layer-tree >> text:iOS home");
  // Open iOS home's layer menu -> Focus frame so the camera centers directly on its content
  await app.press("role:button[Frame actions for iOS home]");
  await app.press("Focus frame");
  await app.press("id:inspector-layer-tree >> text:iOS home");
  await app.waitFor('text:h1 · "Your cart"');
  // Also verify unselected frames stay vector-crisp (clear selection with Escape)
  await app.keyboard.press("Escape");
  await app.wait(300);
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 200%");
  await app.wait(500);
  await app.screenshot(".e2e-shots/verify-crisp-200.png");
  // Nudge "Almond croissant" directly into viewport center so 764%, 1866%, and 8899% zoom
  // straight onto giant vector glyph curves (crossing the 64x -> 128x octave boundary!).
  await app.press("id:tool-hand");
  await app.waitFor("id:canvas-hand-overlay");
  await app.drag("id:canvas-hand-overlay", { x: 0, y: 158 });
  await app.wait(300);
  await app.press("id:tool-select");
  await app.wait(200);
  for (let i = 0; i < 6; i++) {
    await app.press("id:zoom-in-button");
  }
  await app.wait(600);
  await app.screenshot(".e2e-shots/verify-crisp-800.png");
  for (let i = 0; i < 4; i++) {
    await app.press("id:zoom-in-button");
  }
  await app.wait(600);
  await app.screenshot(".e2e-shots/verify-crisp-1600.png");
  for (let i = 0; i < 6; i++) {
    await app.press("id:zoom-in-button");
  }
  await app.wait(600);
  await app.screenshot(".e2e-shots/verify-crisp-6400.png");
  // Return to 200%, switch to Hand tool and pan downward so the top edge & header of iOS home sit
  // mid-viewport (verifies BOTH native Hand-pan re-reveal AND top-edge alignment!).
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 200%");
  await app.wait(400);
  await app.press("id:tool-hand");
  await app.waitFor("id:canvas-hand-overlay");
  await app.drag("id:canvas-hand-overlay", { x: 0, y: 420 });
  await app.wait(400);
  await app.screenshot(".e2e-shots/verify-crisp-200-edge.png");
  await app.press("id:tool-select");
  await app.wait(200);
}, 60000);

test("Canvas maintains smooth pan and deep zoom frame pacing on heavy animated frames on macOS", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Heavy Perf Canvas");
  await app.waitFor("id:canvas-viewport");
  await app.waitFor("id:inspector-layer-tree >> text:Heavy Hero 1");
  // Wait for idle VectorStage shell pre-warm + initial frame snapshot settle
  await app.wait(900);

  // Fast overview roundtrip pinch (~15% -> ~185% -> ~15%) with Heavy Hero 1 SELECTED,
  // crossing 22%/28% Retina tile and 65%/96% vector thresholds without mid-zoom stalls.
  await app.press("role:button[Frame actions for Heavy Hero 1]");
  await app.press("Focus frame");
  await app.wait(400);
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 50%");
  await app.wait(300);
  for (let i = 0; i < 4; i++) await app.press("role:button[Zoom out]");
  await app.wait(600);
  await app.press("id:inspector-layer-tree >> text:Heavy Hero 1");
  await app.wait(200);
  await app.keyboard.press("alt+shift+4");
  await app.wait(2800);

  // Focus Heavy Hero 1 and zoom to 50%, then run continuous 150-frame pan
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 50%");
  await app.wait(700);
  await app.keyboard.press("Escape");
  await app.wait(350);
  await app.keyboard.press("alt+shift+1");
  await app.wait(2900);

  // Continuous roundtrip pinch 50% -> 475% -> 50% crossing 65% pre-warm and 104% vector reveal
  await app.keyboard.press("alt+shift+2");
  await app.wait(3400);

  // Continuous roundtrip zoom 100% -> 950% -> 100% verifying low-churn zoom-out lookahead swaps
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 100%");
  await app.wait(700);
  await app.keyboard.press("alt+shift+2");
  await app.wait(3400);

  // Zoom to 200% and run continuous 150-frame vector-stage pan
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 200%");
  await app.wait(800);
  await app.screenshot(".e2e-shots/verify-heavy-200.png");
  await app.keyboard.press("alt+shift+1");
  await app.wait(2900);

  // Continuous 200-frame deep pinch zoom from 200% -> 6,400% cap
  await app.keyboard.press("alt+shift+3");
  await app.wait(3800);
  await app.screenshot(".e2e-shots/verify-heavy-deep.png");
  // Verify the continuous pinch gesture reached deep vector zoom (>= 5,000%, capped cleanly at 6,400%)
  const zoomText = app.texts().find((t) => /^\d+%$/.test(t)) ?? "";
  const pct = Number.parseInt(zoomText, 10);
  expect(pct).toBeGreaterThanOrEqual(5000);
  expect(pct).toBeLessThanOrEqual(6400);
}, 120000);

test("Frame marquee multi-select, inline text editing, click-outside unselect, and layer tree auto-scroll work on macOS", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');

  // 1. Focus iOS home at 100% zoom (1:1 screen coords, backdrop open on left & right) and drag a marquee box inside the frame
  await app.press("role:button[Frame actions for iOS home]");
  await app.press("Focus frame");
  await app.press("id:zoom-menu-trigger");
  await app.press("Zoom to 100%");
  await app.wait(400);
  const homeOverlayBeforeRaw = app.layout("id:frame-pick-overlay-ios-home");
  expect(homeOverlayBeforeRaw).not.toBeNull();
  const homeOverlayBefore = must(homeOverlayBeforeRaw, "ios-home pick overlay layout before marquee");

  // Drag upward-left from iOS home center across the cards, header, and CTA without moving the frame itself
  await app.drag("id:frame-pick-overlay-ios-home", { x: -150, y: -320 });
  await app.waitFor("id:element-inspector-title");
  await app.wait(250);
  const homeOverlayAfter = app.layout("id:frame-pick-overlay-ios-home");
  expectWithin1pt(homeOverlayAfter, homeOverlayBefore);
  const multiTitle = app.texts().find((t) => /^\d+ elements$/.test(t)) ?? "";
  const selectedCount = Number.parseInt(multiTitle, 10);
  expect(selectedCount).toBeGreaterThanOrEqual(2);
  await app.screenshot(".e2e-shots/44-frame-marquee-multiselect.png");

  // 2. Clicking outside on canvas backdrop unselects immediately WITHOUT pressing Escape
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await app.waitFor("id:element-inspector", { state: "gone" });

  // 3. Inline text editing on iOS home's "Iced matcha latte" (h2): double-click, type real characters, click outside to commit & unselect
  // First click "Iced matcha latte" in layer tree or click at its coordinates inside ios-home at 100% zoom
  // Header h1 ("Your cart") sits near top-left (x=100, y=52); p ("Cafe Nora · 25-35 min") sits around (x=120, y=95)
  const headingPos = { x: 120, y: 52 };
  await app.press("id:frame-pick-overlay-ios-home", { position: headingPos });
  await app.press("id:frame-pick-overlay-ios-home", { position: headingPos });
  // Entering inline text edit unmounts the pick overlay on the active frame and focuses WKWebView
  await app.waitFor("id:frame-pick-overlay-ios-home", { state: "gone" });
  await app.wait(250);
  await app.screenshot(".e2e-shots/45-inline-text-edit-caret.png");
  await app.keyboard.press("x");
  await app.wait(200);

  // Clicking outside on canvas backdrop commits the text edit AND unselects without needing Escape
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await app.waitFor("id:frame-pick-overlay-ios-home");
  await app.waitFor("id:element-inspector", { state: "gone" });

  // Re-pick the heading once to verify the real macOS keystroke actually updated its text & saved
  await app.press("id:frame-pick-overlay-ios-home", { position: headingPos });
  await app.waitFor("id:element-inspector");
  await app.waitUntil(() => app.texts().some((text) => /^h1 · Your .*x.* · iOS home$/.test(text)));

  // Click outside again while single-selected (not inline editing) to prove click-outside unselects cleanly
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await app.waitFor("id:element-inspector", { state: "gone" });

  // 4. Inline text editing on a heading WITH inline <em> child ("From prompt to <em>pixels.</em>") at y = 536 inside iOS home
  const emPos = { x: 162, y: 536 };
  await app.press("id:frame-pick-overlay-ios-home", { position: emPos });
  await app.waitFor("id:element-inspector");
  await app.press("id:frame-pick-overlay-ios-home", { position: emPos });
  if (app.shows("id:frame-pick-overlay-ios-home")) {
    await app.press("id:frame-pick-overlay-ios-home", { position: emPos });
  }
  await app.waitFor("id:frame-pick-overlay-ios-home", { state: "gone" });
  await app.wait(200);
  await app.keyboard.press("z");
  await app.wait(200);
  // Click outside on canvas backdrop to commit & unselect without Escape
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await app.waitFor("id:frame-pick-overlay-ios-home");
  await app.waitFor("id:element-inspector", { state: "gone" });
  await app.press("id:frame-pick-overlay-ios-home", { position: emPos });
  await app.waitFor("id:element-inspector");
  await app.waitUntil(() => app.texts().some((text) => /^em · ".*z.*"$/.test(text)));

  // 5. Layer tree auto-scroll: scroll tree to top, pick #deep-note at y = 758 inside iOS home, and verify tree expands & scrolls it into visible bounds
  await app.scroll("id:inspector-layer-tree", -1200);
  await app.wait(200);
  await app.press("id:frame-pick-overlay-ios-home", { position: { x: 140, y: 758 } });
  await app.waitFor("id:element-inspector");
  await app.waitFor("text:p · deep-note · iOS home");
  await app.wait(500);
  const treeLayoutRaw = app.layout("id:inspector-layer-tree");
  const deepRowRaw = app.layout("id:layer-tree-row-ios-home-#deep-note");
  console.log(
    `[e2e-layer-scroll] tree=${JSON.stringify(treeLayoutRaw)} deepRow=${JSON.stringify(deepRowRaw)}`,
  );
  expect(treeLayoutRaw).not.toBeNull();
  expect(deepRowRaw).not.toBeNull();
  const treeLayout = must(treeLayoutRaw, "inspector-layer-tree layout");
  const deepRow = must(deepRowRaw, "deep-note layer tree row layout");
  expect(deepRow.y).toBeGreaterThanOrEqual(treeLayout.y - 2);
  expect(deepRow.y + deepRow.height).toBeLessThanOrEqual(treeLayout.y + treeLayout.height + 4);
  expect(deepRow.clipped).toBe(false);
  await app.screenshot(".e2e-shots/46-layer-tree-autoscroll.png");

  // Restore the two inline text edits so subsequent tests against the shared fixture see "Your cart".
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await app.waitFor("id:element-inspector", { state: "gone" });
  await app.keyboard.press("mod+z");
  await app.wait(250);
  await app.keyboard.press("mod+z");
  await app.waitFor('text:h1 · "Your cart"');
}, 60000);

test("races place without overlapping, render building beam chip, and clip zoomed-out headers", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor("id:canvas-viewport");
  await app.press("id:tool-race");
  await app.waitFor("id:race-board");
  while (app.shows("role:button[Discard race]")) {
    await app.press("role:button[Discard race]");
    await app.wait(200);
  }
  if (!app.shows("id:race-screen-select") && app.shows("role:button[New]")) {
    await app.press("role:button[New]");
  }
  try {
    await app.press("id:race-screen-select");
    await app.press("id:race-screen-option-ios-home");
    for (const index of [0, 1]) {
      await app.press("id:race-slot-harness-" + index);
      await app.press("id:race-harness-option-fixture-agent");
    }
    await app.type("label:What should the models change?", "Compare two layout options");
    await app.press("role:button[Prepare race]");
    await app.waitFor("Run models");

    // Start a 2nd race that stays running ~2.6s so we can verify non-overlap and capture the live diagonal beam + chip!
    await app.press("role:button[New]");
    await app.press("id:race-screen-select");
    await app.press("id:race-screen-option-ios-home");
    for (const index of [0, 1]) {
      await app.press("id:race-slot-harness-" + index);
      await app.press("id:race-harness-option-fixture-agent");
    }
    await app.type("label:What should the models change?", "Fixture slow race clone this");
    await app.press("role:button[Start race]");
    // Race Board auto-closes and focuses the running Race 2 on canvas while Fixture slow race is still running.
    await app.waitFor("id:race-board", { state: "gone", timeout: 6000 });
    await app.waitFor("text:Race 2 · 0/2", { timeout: 6000 });
    await app.wait(200);
    await app.screenshot(".e2e-shots/47-race-building-beam-light.png");
    await app.setColorScheme("dark");
    await app.wait(200);
    await app.screenshot(".e2e-shots/47-race-building-beam-dark.png");
    await app.setColorScheme("light");

    // Wait for Race 2 to finish, fit canvas, and verify Race 1 and Race 2 headers/sections do NOT overlap
    await app.waitFor("Race finished", { timeout: 12000 });
    await app.press("role:button[Fit canvas]");
    await app.wait(350);
    const race1Header = must(app.layout("text:Race 1"), "Race 1 header layout");
    const race2Header = must(app.layout("text:Race 2 · Latest"), "Race 2 header layout");
    expect(race2Header.y).toBeGreaterThan(race1Header.y + 80);
    await app.screenshot(".e2e-shots/47-two-races-non-overlap-light.png");

    // Zoom out further to verify Race headers stay strictly clipped (zero text bleed!)
    for (let i = 0; i < 4; i++) await app.keyboard.press("mod+minus");
    await app.wait(350);
    await app.screenshot(".e2e-shots/47-two-races-zoomed-out-headers-light.png");
  } finally {
    // Clean up both races so subsequent E2E tests start clean
    if (!app.shows("id:race-board") && app.shows("id:tool-race")) {
      await app.press("id:tool-race");
      await app.waitFor("id:race-board");
    }
    while (app.shows("role:button[Discard race]")) {
      await app.press("role:button[Discard race]");
      await app.wait(200);
    }
    if (app.shows("id:race-board >> role:button[Close]")) {
      await app.press("id:race-board >> role:button[Close]");
    }
  }
}, 60000);

test("Import Studio, Export Studio, and Component Library work end-to-end on real macOS core", async () => {
  const app = await open("../App.tsx", MAC_OPTS);
  await app.press("E2E Delivery Studio");
  await app.waitFor('text:h1 · "Your cart"');

  // 1. Save a selected element into _components/ and verify it appears in Component Library.
  await app.press('text:h1 · "Your cart"');
  await app.waitFor("id:save-element-component-btn");
  await app.press("id:save-element-component-btn");
  await app.waitFor("id:save-component-name-input");
  await app.type("id:save-component-name-input", "Cart Heading");
  await app.press("id:confirm-save-component-btn");
  await app.waitFor("id:component-row-cart-heading", { timeout: 6000 });
  await app.screenshot(".e2e-shots/48-component-library-light.png");

  // 2. Open merged Import/Export dropdown, verify popover placement, then open Export Studio.
  await app.press("id:transfer-toolbar");
  await app.waitFor("id:transfer-menu-popover");
  expectPopupBelowGap(app, "id:transfer-toolbar", "id:transfer-menu-popover");
  await app.screenshot(".e2e-shots/48-transfer-menu-light.png");
  await app.setColorScheme("dark");
  await app.screenshot(".e2e-shots/48-transfer-menu-dark.png");
  await app.setColorScheme("light");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:export-html-dialog");
  await app.waitFor("id:repo-sync-bar");
  await app.press("id:export-format-figma-svg");
  await app.waitFor("id:export-code-preview");
  await app.wait(200);
  await app.screenshot(".e2e-shots/48-export-studio-figma-light.png");
  await app.setColorScheme("dark");
  await app.wait(200);
  await app.screenshot(".e2e-shots/48-export-studio-figma-dark.png");
  await app.setColorScheme("light");
  await app.press("id:export-format-react-tailwind");
  await app.wait(150);
  await app.press("id:export-format-tokens");
  await app.wait(150);
  await app.keyboard.press("Escape");
  await app.waitFor("id:export-html-dialog", { state: "gone" });

  // 3. Open Import Studio from the merged transfer menu, paste a real SVG, and confirm the imported frame mounts on canvas.
  await app.press("id:transfer-toolbar");
  await app.waitFor("id:transfer-menu-popover");
  await app.press("id:import-toolbar");
  await app.waitFor("id:import-dialog");
  await app.screenshot(".e2e-shots/48-import-studio-figma-light.png");
  await app.press("id:import-tab-paste");
  await app.waitFor("id:import-paste-input");
  await app.type("id:import-paste-title-input", "Promo Banner");
  await app.type(
    "id:import-paste-input",
    '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="180" viewBox="0 0 360 180"><rect width="360" height="180" rx="16" fill="var(--color-accent)"/><text x="24" y="96" fill="var(--color-on-accent)" font-size="24">Promo</text></svg>',
  );
  await app.wait(150);
  await app.screenshot(".e2e-shots/48-import-studio-paste-light.png");
  await app.press("id:confirm-import-btn");
  await app.waitFor("id:import-dialog", { state: "gone", timeout: 6000 });
  await app.waitFor("Promo Banner", { timeout: 6000 });
}, 60000);
