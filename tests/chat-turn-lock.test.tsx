import { expect, open, test } from "nsh/test";
import { cloneStarterProject, CORE_MODULE_STUBS, DESKTOP_OPTS, STUB_TURN_EVENTS } from "./helpers";

test("opens Chat Drawer, attaches a local file via paperclip, and streams one accumulated ACP reply", async () => {
  const requests: unknown[] = [];
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.pickOpenFiles": () => ["/tmp/hero-reference.png"],
        "DesignCore.acpStartTurn": (...args: unknown[]) => {
          requests.push(args);
          return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
        },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.waitFor("id:chat-drawer");
  await app.waitFor("Start on a blank canvas");
  expect(app.texts()).toContain("Describe a screen, drop a reference, or use @ and $ skills.");

  await app.press("role:button[Attach file]");
  await app.waitFor("id:chat-file-chip-0 >> text:hero-reference.png");

  await app.press("role:button[Send]");
  await app.waitFor("Hello! How can I help you today?");
  expect(app.shows("id:chat-file-chip-0")).toBe(false);
  expect(JSON.stringify(requests[0])).toContain("reference image: /tmp/hero-reference.png");
  const chatTexts = app.texts();
  expect(chatTexts.filter((t) => t.includes("Hello! How can I help you today?")).length).toBe(1);
  expect(chatTexts.some((t) => /^(?:Worked for .+ · |Activity · )1 step/.test(t))).toBe(true);
});

test("Chat Drawer history, new chat, minimize, and live model popover", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.waitFor("id:chat-drawer");

  await app.press("id:chat-model-trigger");
  await app.waitFor("id:chat-model-popover");
  expect(app.texts()).not.toContain("Harness & model");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Big Pickle")));
  await app.waitFor("⌘1");
  await app.press("role:button[Close model picker]");

  await app.press("role:button[Chat history]");
  await app.waitFor("History");
  await app.waitFor("No history yet");
  await app.press("role:button[New chat] >> nth=0");
  await app.waitFor("Start on a blank canvas");
  await app.press("role:button[Chat history]");
  await app.waitFor("History");
  expect(app.texts().some((t) => t.startsWith("0 turns ·"))).toBe(true);
  await app.press("role:button[New chat] >> nth=0");
  await app.waitFor("Start on a blank canvas");
  expect(app.texts()).not.toContain("Collapse chat");
});

test("canvas mutations wait for the project agent turn to finish", async () => {
  const project = cloneStarterProject().project;
  let running = false;
  let blockedWrites = 0;
  const attemptedSave = (_slug: string, next: typeof project) => {
    if (running) blockedWrites += 1;
    return running ? project : next;
  };
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: { "lane/core": {
      ...CORE_MODULE_STUBS,
      "DesignCore.listProjects": [{ slug: "starter-ios-app", project, projectDir: "/tmp/starter" }],
      "DesignCore.acpStartTurn": () => {
        running = true;
        return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
      },
      "DesignCore.acpNextBatch": () => ({ status: running ? "running" : "completed", events: STUB_TURN_EVENTS }),
      "DesignCore.saveManifestCoalesced": attemptedSave,
      "DesignCore.saveManifestWithFrames": attemptedSave,
    } },
  });
  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.type("label:Ask the agent…", "Edit the home screen");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Stop turn]");
  await app.press("id:canvas-backdrop", { position: { x: 14, y: 14 } });
  await app.waitFor("id:frame-agent-lock-web-page");
  await app.drag("id:frame-header-web-page", { x: 60, y: 0 });
  await app.press("id:frame-header-web-page");
  await app.keyboard.press("ArrowRight");
  await app.keyboard.press("Backspace");
  await app.keyboard.press("mod+d");
  expect(blockedWrites).toBe(0);
  expect(app.shows("id:workspace-toast")).toBe(false);
  expect(app.shows("id:frame-header-web-page")).toBe(true);
  expect(app.shows("id:frame-corner-handle-web-page")).toBe(false);

  running = false;
  await app.waitUntil(() => !app.shows("role:button[Stop turn]"));
  await app.press("id:frame-header-web-page");
  await app.keyboard.press("Backspace");
  expect(app.shows("id:frame-header-web-page")).toBe(false);
});

test("model picker saves the file-write approval preference for the next turn", async () => {
  let autoApproveForTurn: unknown;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: { "lane/core": {
      ...CORE_MODULE_STUBS,
      "DesignCore.setAutoApprove": false,
      "DesignCore.acpStartTurn": (_slug: unknown, _harness: unknown, _prompt: unknown, autoApprove: unknown) => {
        autoApproveForTurn = autoApprove;
        return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
      },
    } },
  });
  await app.press("Starter iOS App");
  await app.press("id:chat-model-trigger");
  await app.press("id:chat-approval-trigger");
  await app.press("id:chat-approval-ask");
  await app.waitFor("id:chat-approval-trigger >> text:Ask for approval");
  await app.press("role:button[Close model picker]");
  await app.type("label:Ask the agent…", "Tighten the sidebar");
  await app.press("role:button[Send]");
  await app.waitUntil(() => autoApproveForTurn === false);
});

test("restores the saved active chat and routes a late reply to the originating chat", async () => {
  let releaseReply = false;
  let lastSaved = "";
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpNextBatch": () => ({ status: releaseReply ? "completed" : "running", events: releaseReply ? STUB_TURN_EVENTS : [] }),
        "DesignCore.saveChatHistory": (_slug: string, history: string) => {
          lastSaved = history;
          return null;
        },
        "DesignCore.loadChatHistory": JSON.stringify({
          sessions: [
            {
              id: "other-chat",
              title: "Other saved chat",
              createdAt: "2026-11-26T01:00:00Z",
              updatedAt: "2026-11-26T01:00:00Z",
              archived: false,
              messages: [],
            },
            {
              id: "saved-chat",
              title: "Original saved chat",
              createdAt: "2026-11-25T01:00:00Z",
              updatedAt: "2026-11-25T01:00:00Z",
              archived: false,
              messages: [{
                id: "saved-message",
                role: "assistant",
                content: "Restored saved reply",
                createdAt: "2026-11-25T01:00:01Z",
              }],
            },
          ],
          activeSessionId: "saved-chat",
        }),
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("Restored saved reply");

  await app.type("label:Ask the agent…", "Keep the reply in this chat");
  await app.press("role:button[Send]");
  expect(app.shows("role:button[Stop turn]")).toBe(true);
  await app.press("role:button[New chat]");
  expect(app.texts()).not.toContain("Restored saved reply");
  await app.press("role:button[Projects]");
  await app.waitFor("New project");
  releaseReply = true;
  await app.waitUntil(() => lastSaved.includes("Hello! How can I help you today?"));
  expect(lastSaved).toContain('"turnStatus":"done"');

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-drawer");
  expect(app.texts()).not.toContain("Hello! How can I help you today?");
  expect(app.shows("role:button[Stop turn]")).toBe(false);
  await app.press("role:button[Chat history]");
  await app.press("Original saved chat");
  await app.waitFor("Hello! How can I help you today?");
  expect(app.texts()).toContain("Restored saved reply");
});

test("inline <think> blocks are stripped from assistant chat text and routed into Activity", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpNextBatch": { status: "completed", events: [
          {
            seq: 1,
            turnId: "turn-1",
            kind: "status",
            message: "Connecting agent & local tools",
            toolName: "phase",
            permissionId: null,
            tsMs: 10,
          },
          {
            seq: 2,
            turnId: "turn-1",
            kind: "text",
            message: "<think>**Inspecting frames** Checking spacing tokens.</think>Updated hero card spacing cleanly.",
            toolName: null,
            permissionId: null,
            tsMs: 20,
          },
        ] },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.type("label:Ask the agent…", "Polish spacing");
  await app.press("role:button[Send]");
  await app.waitFor("Updated hero card spacing cleanly.");
  expect(app.texts().some((t) => t.includes("<think>"))).toBe(false);
  expect(app.texts().some((t) => t.includes("Checking spacing tokens."))).toBe(false);

  await app.press("role:button[Agent activity]");
  await app.waitFor("Inspecting frames");
});

test("Chat model picker caches the last selected harness, model, and effort across restarts and tab switches", async () => {
  const persisted: Array<{ harness: string; model: string; effort: string }> = [];
  const claudeCatalog = {
    harness: "claude",
    harnessLabel: "Claude Code",
    live: true,
    models: [
      { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
    ],
    currentModel: "claude-sonnet-4-6",
    efforts: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    currentEffort: "medium",
  };
  const opencodeCatalog = {
    harness: "opencode",
    harnessLabel: "OpenCode",
    live: true,
    models: [
      { value: "opencode/big-pickle", name: "Big Pickle" },
      { value: "opencode/small-olive", name: "Small Olive" },
    ],
    currentModel: "opencode/big-pickle",
    efforts: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    currentEffort: "low",
  };

  // Session 1: choose Claude Opus 4.6 + High effort, verify persistence, then switch tabs and switch back
  const app1 = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpReadCatalogCache": [
          { harness: "claude", updatedAt: Date.now(), catalog: claudeCatalog },
          { harness: "opencode", updatedAt: Date.now(), catalog: opencodeCatalog },
        ],
        "DesignCore.acpProbeHarness": (_slug: string, harness: string) =>
          harness === "claude" ? claudeCatalog : opencodeCatalog,
        "DesignCore.setLastChatSelection": (harness: string, model: string, effort: string) => {
          persisted.push({ harness, model, effort });
          return true;
        },
      },
    },
  });

  await app1.press("Starter iOS App");
  await app1.waitFor("id:chat-drawer");
  await app1.press("id:chat-model-trigger");
  await app1.waitFor("id:chat-model-popover");
  await app1.press("id:chat-harness-tabs >> role:button[Claude Code]");
  await app1.waitFor("id:chat-model-list-scroll >> text:Claude Opus 4.6");
  await app1.press("id:chat-model-list-scroll >> text:Claude Opus 4.6");
  await app1.waitFor("id:chat-model-popover", { state: "gone" });

  await app1.press("id:chat-model-trigger");
  await app1.waitFor("id:chat-reasoning-controls");
  await app1.press("id:chat-reasoning-controls >> text:High");
  await app1.press("id:chat-model-backdrop");
  expect(app1.texts().some((text) => text === "Opus 4.6")).toBe(true);
  expect(app1.texts().some((text) => text === "High")).toBe(true);
  expect(app1.texts().some((text) => text.includes("Claude Opus 4.6") || text.includes("· High"))).toBe(false);
  expect(persisted.at(-1)).toEqual({
    harness: "claude",
    model: "claude-opus-4-6",
    effort: "high",
  });

  // Switching to OpenCode and back to Claude restores Claude Opus 4.6 instead of snapping to index 0
  await app1.press("id:chat-model-trigger");
  await app1.press("id:chat-harness-tabs >> role:button[OpenCode]");
  await app1.press("id:chat-harness-tabs >> role:button[Claude Code]");
  await app1.press("id:chat-model-backdrop");
  expect(app1.texts().some((text) => text === "Opus 4.6")).toBe(true);

  // Session 2: reopen Lane with cached settings on disk and verify immediate restore
  const app2 = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.getSettings": {
          ...CORE_MODULE_STUBS["DesignCore.getSettings"],
          defaultHarness: "opencode",
          defaultModel: "",
          defaultReasoningEffort: "default",
          lastChatHarness: "claude",
          lastChatModel: "claude-opus-4-6",
          lastChatReasoningEffort: "high",
          lastModelsByHarness: { claude: "claude-opus-4-6" },
        },
        "DesignCore.acpReadCatalogCache": [
          { harness: "claude", updatedAt: Date.now(), catalog: claudeCatalog },
        ],
        "DesignCore.acpProbeHarness": (_slug: string, harness: string) =>
          harness === "claude" ? claudeCatalog : opencodeCatalog,
      },
    },
  });

  await app2.press("Starter iOS App");
  await app2.waitFor("id:chat-drawer");
  expect(app2.texts().some((text) => text === "Opus 4.6")).toBe(true);
  expect(app2.texts().some((text) => text === "High")).toBe(true);
  expect(app2.texts().some((text) => text.includes("Claude Opus 4.6") || text.includes("· High"))).toBe(false);
});

test("Chat renders reference MCP tool results as a 2-column visual screen grid and attaches cards to prompt", async () => {
  const cardsPayload = JSON.stringify([
    {
      id: "ref-n8n-1",
      title: "Workflow Canvas",
      app: "n8n",
      pattern: "Automation",
      platform: "web",
      theme: "light",
      thumbnailUrl: "http://127.0.0.1:43299/_plugin/asset?path=assets/web/n8n/canvas.png",
      filePath: "assets/web/n8n/canvas.png",
    },
    {
      id: "ref-zapier-2",
      title: "LeadGen CRM Flow",
      app: "Zapier",
      pattern: "Workflow",
      platform: "web",
      theme: "light",
      thumbnailUrl: "http://127.0.0.1:43299/_plugin/asset?path=assets/web/zapier/flow.png",
      filePath: "assets/web/zapier/flow.png",
    },
  ]);

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpNextBatch": {
          status: "completed",
          events: [
            {
              seq: 1,
              turnId: "turn-1",
              kind: "tool",
              message: "References · search_references",
              toolName: "mcp__refs__search_references",
              permissionId: null,
              tsMs: 100,
              cardsJson: cardsPayload,
            },
            {
              seq: 2,
              turnId: "turn-1",
              kind: "text",
              message: "Here are 2 real workflow builder screens.",
              toolName: null,
              permissionId: null,
              tsMs: 120,
              cardsJson: null,
            },
          ],
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-drawer");
  await app.type("label:Ask the agent…", "Find workflow builders");
  await app.press("role:button[Send]");
  await app.waitFor("id:mcp-cards-grid");
  await app.waitFor("id:mcp-card-ref-n8n-1 >> text:n8n");
  await app.waitFor("id:mcp-card-ref-zapier-2 >> text:Zapier");

  // Cards are arranged side-by-side in a 2-column row
  const card1 = app.layout("id:mcp-card-ref-n8n-1");
  const card2 = app.layout("id:mcp-card-ref-zapier-2");
  if (!card1 || !card2) throw new Error("Missing reference card layouts");
  expect(Math.abs(card1.y - card2.y)).toBeLessThanOrEqual(4);
  expect(card2.x).toBeGreaterThan(card1.x + card1.width / 2);

  // Clicking Prompt attaches the card reference into the composer
  await app.press("id:mcp-card-prompt-ref-n8n-1");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Workflow Canvas")));
});

test("Activity groups tool schemas, filters noise, inspects tool details, and collapses >2 reference cards", async () => {
  const threeCards = JSON.stringify([
    { id: "ref-1", title: "Screen One", app: "Linear", platform: "Web" },
    { id: "ref-2", title: "Screen Two", app: "Stripe", platform: "Web" },
    { id: "ref-3", title: "Screen Three", app: "Raycast", platform: "macOS" },
  ]);
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpNextBatch": {
          status: "completed",
          events: [
            {
              seq: 1,
              turnId: "turn-1",
              kind: "status",
              message: "Reusing warm agent session",
              toolName: "phase",
              permissionId: null,
              tsMs: 50,
            },
            {
              seq: 2,
              turnId: "turn-1",
              kind: "tool",
              message: "File /tmp/demo/mcp/refs/search_references.json",
              toolName: "File /tmp/demo/mcp/refs/search_references.json",
              toolId: "tc-s1",
              toolKind: "read",
              toolStatus: "done",
              meta: "refs/search_references.json",
              permissionId: null,
              tsMs: 60,
            },
            {
              seq: 3,
              turnId: "turn-1",
              kind: "tool",
              message: "File /tmp/demo/mcp/refs/get_reference.json",
              toolName: "File /tmp/demo/mcp/refs/get_reference.json",
              toolId: "tc-s2",
              toolKind: "read",
              toolStatus: "done",
              meta: "refs/get_reference.json",
              permissionId: null,
              tsMs: 70,
            },
            {
              seq: 4,
              turnId: "turn-1",
              kind: "tool",
              message: "Run ls -la /tmp/demo/very/long/path/that/would/otherwise/truncate",
              toolName: "Run ls -la /tmp/demo/very/long/path/that/would/otherwise/truncate",
              toolId: "tc-cmd",
              toolKind: "execute",
              toolStatus: "done",
              detail: "$ ls -la /tmp/demo/very/long/path\n\nOutput:\ntotal 16",
              permissionId: null,
              tsMs: 80,
              cardsJson: threeCards,
            },
            {
              seq: 5,
              turnId: "turn-1",
              kind: "status",
              message: "checkpoint",
              toolName: "checkpoint",
              permissionId: null,
              tsMs: 90,
            },
            {
              seq: 6,
              turnId: "turn-1",
              kind: "status",
              message: "[change] pages/ios-home.html",
              toolName: "change",
              permissionId: null,
              tsMs: 95,
            },
            {
              seq: 7,
              turnId: "turn-1",
              kind: "text",
              message: "Updated the hero frame.",
              toolName: null,
              permissionId: null,
              tsMs: 110,
            },
          ],
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-drawer");
  await app.type("label:Ask the agent…", "Inspect and update");
  await app.press("role:button[Send]");
  await app.waitFor("Updated the hero frame.");

  // >2 reference cards default to 1 compact row with "Show all 3" toggle
  await app.waitFor("References · 3");
  await app.waitFor("Show all 3");
  expect(app.texts()).not.toContain("Raycast");
  await app.press("Show all 3");
  await app.waitFor("Raycast");

  // Open Activity timeline: noise filtered, 2 schemas grouped, shell command inspectable
  await app.press("role:button[Agent activity]");
  await app.waitFor("Loaded 2 tool schemas");
  expect(app.texts()).not.toContain("Reusing warm agent session");
  await app.press("role:button[Inspect Run ls -la /tmp/demo/very/long/path/that/would/otherwise/truncate]");
  await app.waitUntil(() => app.texts().some((t) => t.includes("$ ls -la /tmp/demo/very/long/path")));

  // Expandable changed-files row replaces static Follow up bar
  await app.waitFor("1 file changed · ios-home.html");
  expect(app.texts()).not.toContain("Follow up");
  await app.press("role:button[Show changed files]");
  await app.waitFor("pages/ios-home.html");
});
