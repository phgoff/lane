import { expect, open, test } from "nsh/test";
import {
  CLAUDE_RACE_FRAME,
  CLAUDE_RACE_HEADER,
  cloneStarterProject,
  CORE_MODULE_STUBS,
  DESKTOP_OPTS,
  OPEN_CODE_RACE_FRAME,
  OPEN_CODE_RACE_HEADER,
  openCompletedRace,
  STUB_RACE_SESSION,
  TEST_STARTER_COMMENT,
} from "./helpers";

test("race setup names its screen and reference and can close with Escape", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.press("role:button[Race]");
  await app.waitFor("Screen to change");
  await app.press("id:race-screen-select");
  await app.press("id:race-screen-option-web-page");
  await app.waitFor("Reference (optional)");
  expect(app.shows("label:What should the models change?")).toBe(true);
  expect(app.shows("role:button[Prepare race]")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.shows("id:race-board")).toBe(false);
  expect(app.accessibility("role:button[Race]")?.selected).toBe(false);
  await app.press("role:button[Race]");
  await app.waitFor("id:race-board");
  await app.press("id:canvas-backdrop", { position: { x: 8, y: 8 } });
  expect(app.shows("id:race-board")).toBe(true);
  await app.press("id:race-board >> role:button[Close]");
  expect(app.shows("id:race-board")).toBe(false);
  expect(app.accessibility("role:button[Race]")?.selected).toBe(false);
});

test("race setup auto-switches portrait iOS screen to Desktop Web 1440x900 for web prompts", async () => {
  let startedPrompt = "";
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.raceStartSlots": (_slug: string, prompt: string) => {
          startedPrompt = prompt;
          return { ...STUB_RACE_SESSION, prompt, targetWidth: 1440, targetHeight: 900, targetDevice: "web" };
        },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.press("role:button[Race]");
  await app.waitFor("id:race-viewport-select");
  await app.type("label:What should the models change?", "clone this web");
  await app.waitFor("id:race-viewport-select >> text:Auto · Desktop Web · 1440×900");
  await app.press("role:button[Prepare race]");
  await app.waitUntil(() => startedPrompt.includes("Target viewport: Desktop Web · 1440×900 [web/desktop-1440] (1440x900)"));
});

test("opens the command palette, promotes a race candidate, and restores the race on Undo", async () => {
  const starter = cloneStarterProject();
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    width: 4300,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starter],
        "DesignCore.canUndo": true,
        "DesignCore.restoreProject": starter.project,
        "DesignCore.raceList": [STUB_RACE_SESSION],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("iOS home");

  await app.keyboard.press("mod+k");
  await app.waitFor("Command palette");
  await app.press("role:button[Close]");

  await app.press("role:button[Race]");
  await app.waitFor("Race Board");
  await app.press("role:button[New]");
  await app.press("role:button[Prepare race]");
  await app.waitFor("role:button[Promote OpenCode]");

  await app.press("role:button[Promote OpenCode]");
  await app.waitFor("id:race-candidate-cand-1-opencode >> text:Active");
  expect(app.shows("id:race-candidate-cand-1-opencode >> text:Active")).toBe(true);
  expect(app.enabled("role:button[Switch to Claude Code]")).toBe(true);
  await app.press("role:button[Close]");
  const activeFrame = "id:canvas-race-header-cand-1-opencode >> text:Active";
  await app.waitFor(activeFrame);

  await app.press("role:button[Undo]");
  expect(app.shows(activeFrame)).toBe(false);
  await app.press("role:button[Race]");
  expect(app.enabled("role:button[Promote OpenCode]")).toBe(true);
});

test("completed race frames keep their anchor and candidate IDs when selecting and adding frames", async () => {
  const app = await openCompletedRace();
  const candidateFrames = [OPEN_CODE_RACE_FRAME, CLAUDE_RACE_FRAME];
  const candidateHeaders = [OPEN_CODE_RACE_HEADER, CLAUDE_RACE_HEADER];
  for (const header of candidateHeaders) {
    await app.waitFor(`${header} >> role:button[Promote]`);
  }
  const originalBounds = candidateFrames.map((frame) => app.layout(frame));
  const worldBounds = app.layout("id:canvas-world");
  for (const bounds of originalBounds) {
    expect(bounds?.width ?? 0).toBeGreaterThan(0);
    expect(bounds?.height ?? 0).toBeGreaterThan(0);
    expect((worldBounds?.x ?? 0) + (worldBounds?.width ?? 0)).toBeGreaterThanOrEqual(
      (bounds?.x ?? 0) + (bounds?.width ?? 0),
    );
  }

  await app.press("text:Web page >> nth=0");
  expect(app.value("label:Frame title")).toBe("Web page");
  expect(candidateFrames.map((frame) => app.layout(frame))).toEqual(originalBounds);

  await app.press("role:button[Add frame]");
  await app.press("text:iPhone 18 Pro >> nth=0");
  await app.waitFor("iPhone 18 Pro");
  expect(app.value("label:Frame title")).toBe("iPhone 18 Pro");

  await app.waitFor(`${OPEN_CODE_RACE_HEADER} >> text:OpenCode`);
  await app.waitFor(`${CLAUDE_RACE_HEADER} >> text:Claude Code`);
  for (const [index, frame] of candidateFrames.entries()) {
    expect(app.enabled(`${candidateHeaders[index]} >> role:button[Promote]`)).toBe(true);
    expect(app.layout(frame)?.width).toBe(originalBounds[index]?.width);
    expect(app.layout(frame)?.height).toBe(originalBounds[index]?.height);
  }
  expect(app.texts()).not.toContain("Unknown race preview file");
});

test("archiving a race hides it from the active list and canvas, and restoring brings it back", async () => {
  const app = await openCompletedRace();
  await app.waitFor(OPEN_CODE_RACE_FRAME);
  await app.press("role:button[Race]");
  await app.waitFor("id:race-board >> role:button[Archive race]");
  await app.press("id:race-board >> role:button[Archive race]");
  await app.waitFor(OPEN_CODE_RACE_FRAME, { state: "gone" });
  await app.press("role:button[Show archived races]");
  await app.waitFor("role:button[Restore race]");
  await app.press("role:button[Restore race]");
  await app.waitFor(OPEN_CODE_RACE_FRAME);
});

test("playing a race candidate shows its label and Promote, then returns to the canvas and race history", async () => {
  const app = await openCompletedRace();
  const play = `${OPEN_CODE_RACE_HEADER} >> role:button[Play OpenCode live]`;
  await app.waitFor(play);
  await app.press(play);

  const preview = "id:live-preview-stage";
  await app.waitFor(`${preview} >> text:Live preview`);
  await app.waitFor("id:live-preview-model >> text:OpenCode · iOS home");
  await app.press("id:live-preview-model");
  await app.press("role:button[Switch preview to Claude Code]");
  await app.waitFor("id:live-preview-model >> text:Claude Code · iOS home");
  await app.press("id:live-preview-model");
  await app.press("role:button[Switch preview to OpenCode]");
  await app.waitFor("id:live-preview-model >> text:OpenCode · iOS home");
  expect(app.enabled(`${preview} >> role:button[Promote]`)).toBe(true);
  await app.press(`${preview} >> role:button[Exit preview]`);

  await app.waitFor(preview, { state: "gone" });
  await app.waitFor("id:frame-header-ios-home");
  await app.waitFor(play);
  await app.waitFor(`${CLAUDE_RACE_HEADER} >> role:button[Play Claude Code live]`);
  await app.press("role:button[Race]");
  await app.waitFor("id:race-candidate-cand-1-opencode >> role:button[Play OpenCode live]");
  expect(app.enabled("id:race-candidate-cand-2-claude >> role:button[Play Claude Code live]")).toBe(true);
  expect(app.shows("id:race-candidate-cand-1-opencode >> text:Ready")).toBe(false);
});

test("promotes a race candidate, switches to its sibling, and retains both candidates after Undo", async () => {
  const app = await openCompletedRace();
  const first = "id:race-candidate-cand-1-opencode";
  const second = "id:race-candidate-cand-2-claude";
  await app.press("role:button[Race]");
  await app.press(`${first} >> role:button[Promote OpenCode]`);
  await app.waitFor(`${first} >> text:Active`);
  const switchToSibling = `${second} >> role:button[Switch to Claude Code]`;
  expect(app.enabled(switchToSibling)).toBe(true);
  expect(app.shows(`${second} >> text:Discarded`)).toBe(false);

  await app.press(switchToSibling);
  await app.waitFor(`${second} >> text:Active`);
  expect(app.enabled(`${first} >> role:button[Switch to OpenCode]`)).toBe(true);
  await app.press("role:button[Close]");
  await app.waitFor(`${CLAUDE_RACE_HEADER} >> text:Active`);

  await app.press("role:button[Undo]");
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.waitFor(OPEN_CODE_RACE_HEADER);
  await app.waitFor(CLAUDE_RACE_HEADER);
  await app.press("role:button[Race]");
  expect(app.enabled(`${first} >> role:button[Promote OpenCode]`)).toBe(true);
  expect(app.enabled(`${second} >> role:button[Promote Claude Code]`)).toBe(true);
});

test("race promotion errors appear in a clean dismissible workspace toast", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.racePromoteWinner": () => {
          throw new Error("Error: Candidate `cand-1-opencode` is not ready to promote");
        },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.press("role:button[Race]");
  await app.press("role:button[Prepare race]");
  await app.waitFor("role:button[Promote OpenCode]");
  expect(app.shows("id:workspace-toast")).toBe(false);
  await app.press("role:button[Promote OpenCode]");

  const message = "Candidate cand-1-opencode is not ready to promote";
  await app.waitFor("id:workspace-toast");
  expect(app.shows(`id:workspace-toast >> text:${message}`)).toBe(true);
  expect(app.texts().filter((value) => value.includes("not ready to promote"))).toEqual([message]);
  await app.press("role:button[Dismiss notification]");
  expect(app.shows("id:workspace-toast")).toBe(false);
});

test("running race candidates show working dots and disable promotion", async () => {
  const runningRace = {
    ...STUB_RACE_SESSION,
    status: "running",
    candidates: [
      { ...STUB_RACE_SESSION.candidates[0], status: "running" },
      { ...STUB_RACE_SESSION.candidates[1], status: "failed" },
      {
        ...STUB_RACE_SESSION.candidates[1],
        candidateId: "cand-3-codex",
        harness: "codex",
        label: "Codex",
        status: "completed",
      },
    ],
  };
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.raceList": [runningRace],
      },
    },
  });
  await app.press("Starter iOS App");
  await app.press("role:button[Race]");
  const candidate = "id:race-candidate-cand-1-opencode";
  const promote = "role:button[Promote OpenCode]";
  await app.waitFor(promote);
  expect(app.enabled(promote)).toBe(false);
  expect(app.enabled("role:button[Promote Claude Code]")).toBe(false);
  expect(app.enabled("role:button[Promote Codex]")).toBe(false);
  expect(app.shows(`${candidate} >> id:frame-working-indicator`)).toBe(true);
  expect(app.shows(`${candidate} >> text:Working`)).toBe(true);
});

test("Blind arena masks contender names until reveal and exports a shareable race card", async () => {
  const app = await openCompletedRace();
  await app.press("role:button[Race]");
  await app.waitFor("role:button[Enable blind arena]");
  await app.press("role:button[Enable blind arena]");
  await app.waitFor("text:Contender A");
  await app.waitFor("text:Contender B");
  expect(app.shows("id:race-candidate-cand-1-opencode >> text:OpenCode")).toBe(false);

  await app.press("role:button[Reveal blind models]");
  await app.waitFor("id:race-candidate-cand-1-opencode >> text:OpenCode");

  await app.press("role:button[Export race card]");
  await app.waitFor("id:workspace-toast >> text:Saved race-card-light.png (path copied)");
});

test("Settings keeps registry and storage drafts across sections and shows validation errors", async () => {
  let saves = 0;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: { "lane/core": {
      ...CORE_MODULE_STUBS,
      "DesignCore.saveSettings": (settings: unknown) => { saves++; return settings; },
    } },
  });
  await app.press("id:open-settings-btn");
  await app.waitFor("id:settings-dialog-body");
  await app.waitFor("Default model");
  await app.press("id:settings-tab-agents");
  await app.waitFor("Built-in agents");
  await app.waitFor("Missing");
  expect(app.texts()).not.toContain("Installed");
  await app.press("role:button[Add agent]");
  await app.press("role:button[Save settings]");
  await app.waitFor("id:settings-error");
  expect(app.shows("id:settings-dialog")).toBe(true);
  await app.type("label:Agent name", "Custom ACP");
  await app.type("label:Command", "custom-acp");
  await app.press("id:settings-tab-mcp");
  await app.waitFor("Built-in Lane MCP");
  await app.press("role:button[Add server]");
  await app.type("label:Server name", "Draft MCP");
  await app.type("label:Command", "reference-mcp");
  await app.press("role:button[Test]");
  await app.waitFor("Connected · 1 tool · reference_search");
  await app.type("label:Server name", "Edited MCP");
  expect(app.shows("text:Connected · 1 tool · reference_search")).toBe(false);
  await app.press("id:settings-tab-storage");
  await app.waitFor("Local frame server");
  await app.type("label:Projects root", "/tmp/lane-test/other-projects");
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("Fit canvas to frames");
  await app.waitFor("Open Properties tab");
  expect(app.shows("text:Canvas, Theme, or System tab")).toBe(false);
  await app.press("id:settings-tab-agents");
  expect(app.value("label:Agent name")).toBe("Custom ACP");
  await app.press("id:settings-tab-storage");
  expect(app.value("label:Projects root")).toBe("/tmp/lane-test/other-projects");
  await app.press("role:button[Cancel]");
  expect(app.shows("id:settings-dialog")).toBe(false);
  expect(saves).toBe(0);
});

test("Settings keeps the draft open when native Save fails", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.saveSettings": () => { throw new Error("Settings folder is not writable"); },
      },
    },
  });
  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-storage");
  await app.type("label:Projects root", "/tmp/lane-test/keep-this-root");
  await app.press("role:button[Save settings]");
  await app.waitFor("Settings folder is not writable");
  expect(app.shows("id:settings-dialog")).toBe(true);
  expect(app.value("label:Projects root")).toBe("/tmp/lane-test/keep-this-root");
});

test("Settings AI Assets tab reveals providers on demand and Esc closes Settings", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-ai-assets");
  expect(app.texts()).toContain("AI Assets");
  expect(app.texts()).toContain("xAI");
  expect(app.texts()).toContain("fal.ai");
  expect(app.texts()).toContain("Gemini");
  expect(app.shows("label:xAI API key")).toBe(false);
  expect(app.shows("label:fal.ai API key")).toBe(false);
  expect(app.shows("label:Gemini API key")).toBe(false);

  await app.press("role:button[Add xAI]");
  await app.waitFor("label:xAI API key");
  await app.press("role:button[Remove xAI]");
  expect(app.shows("label:xAI API key")).toBe(true);
  await app.press("role:button[Cancel Remove xAI]");
  expect(app.shows("label:xAI API key")).toBe(true);
  await app.press("role:button[Remove xAI]");
  await app.press("role:button[Confirm Remove xAI]");
  await app.waitFor("label:xAI API key", { state: "gone" });

  await app.press("role:button[Add fal.ai]");
  await app.waitFor("label:fal.ai API key");
  await app.press("role:button[Remove fal.ai]");
  await app.press("role:button[Confirm Remove fal.ai]");
  await app.waitFor("label:fal.ai API key", { state: "gone" });

  await app.keyboard.press("escape");
  await app.waitFor("id:settings-tab-ai-assets", { state: "gone" });
});

test("Settings agent toggles persist disabledHarnesses/enabled, filter model picker, and fall back when active harness is disabled", async () => {
  let savedSettings: Record<string, unknown> | undefined;
  const customHarnesses = [
    {
      id: "custom-alpha",
      label: "Alpha Agent",
      command: "alpha-acp",
      args: [],
      env: {},
      injectMcp: true,
      enabled: true,
      defaultModel: "alpha/model-mini",
      icon: "terminal",
      modelPrefix: "alpha/",
    },
    {
      id: "custom-beta",
      label: "Beta Runner",
      command: "beta-acp",
      args: ["--stdio"],
      env: {},
      injectMcp: false,
      enabled: true,
      defaultModel: "beta/model-pro",
      icon: "terminal",
      modelPrefix: "beta/",
    },
  ];
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.getSettings": {
          ...CORE_MODULE_STUBS["DesignCore.getSettings"],
          defaultHarness: "opencode",
          disabledHarnesses: [],
          customHarnesses,
        },
        "DesignCore.acpListHarnesses": [
          ...CORE_MODULE_STUBS["DesignCore.acpListHarnesses"],
          {
            id: "custom-alpha",
            label: "Alpha Agent",
            command: "alpha-acp",
            available: true,
            resolvedPath: "/usr/local/bin/alpha-acp",
            custom: true,
            enabled: true,
            defaultModel: "alpha/model-mini",
            icon: "terminal",
            modelPrefix: "alpha/",
          },
          {
            id: "custom-beta",
            label: "Beta Runner",
            command: "beta-acp --stdio",
            available: true,
            resolvedPath: "/usr/local/bin/beta-acp",
            custom: true,
            enabled: true,
            defaultModel: "beta/model-pro",
            icon: "terminal",
            modelPrefix: "beta/",
          },
        ],
        "DesignCore.saveSettings": (settings: Record<string, unknown>) => {
          savedSettings = settings;
          return settings;
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-drawer");
  expect(app.shows("id:chat-model-provider-badge")).toBe(false);

  await app.press("id:chat-model-trigger");
  await app.waitFor("id:chat-model-popover");
  expect(app.shows("id:chat-harness-tabs >> role:button[OpenCode]")).toBe(true);
  expect(app.shows("id:chat-harness-tabs >> role:button[Claude Code]")).toBe(true);
  expect(app.shows("id:chat-harness-tabs >> role:button[Alpha Agent]")).toBe(true);
  expect(app.shows("id:chat-harness-tabs >> role:button[Beta Runner]")).toBe(true);
  expect(app.shows("id:chat-harness-tabs >> role:button[Codex]")).toBe(false);
  expect(app.shows("id:chat-harness-tabs >> role:button[Pi]")).toBe(false);

  await app.press("id:chat-harness-tabs >> role:button[Alpha Agent]");
  await app.press("id:chat-model-backdrop");
  await app.waitFor("id:chat-model-provider-badge >> text:AA");

  await app.press("id:chat-model-trigger");
  await app.press("id:chat-harness-tabs >> role:button[Beta Runner]");
  await app.press("id:chat-model-backdrop");
  await app.waitFor("id:chat-model-provider-badge >> text:BR");

  await app.press("role:button[Projects]");
  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-agents");
  await app.waitFor("id:settings-agent-toggle-opencode");
  await app.waitFor("id:settings-agent-toggle-codex");
  await app.waitFor("id:settings-agent-toggle-custom-beta");
  // Missing built-in adapter renders OFF and disabled.
  let codexPressErr = "";
  try {
    await app.press("id:settings-agent-toggle-codex");
  } catch (err) {
    codexPressErr = String(err);
  }
  expect(codexPressErr).toContain("disabled");
  await app.press("id:settings-agent-toggle-opencode");
  await app.press("id:settings-agent-toggle-custom-beta");
  await app.press("role:button[Save settings]");
  await app.waitFor("id:settings-dialog", { state: "gone" });

  expect(savedSettings).toMatchObject({
    disabledHarnesses: ["opencode"],
    customHarnesses: [
      { id: "custom-alpha", enabled: true },
      { id: "custom-beta", enabled: false },
    ],
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-drawer");
  await app.press("id:chat-model-trigger");
  await app.waitFor("id:chat-model-popover");
  expect(app.shows("id:chat-harness-tabs >> role:button[OpenCode]")).toBe(false);
  expect(app.shows("id:chat-harness-tabs >> role:button[Beta Runner]")).toBe(false);
  expect(app.shows("id:chat-harness-tabs >> role:button[Claude Code]")).toBe(true);
  expect(app.shows("id:chat-harness-tabs >> role:button[Alpha Agent]")).toBe(true);
});

test("Settings MCP tab exposes Connect IDE copy actions and comments Fix all auto-resolves on completion", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.commentsList": [TEST_STARTER_COMMENT],
        "DesignCore.acpNextBatch": {
          status: "completed",
          events: [
            {
              seq: 1,
              turnId: "turn-1",
              kind: "text",
              message: "Fixed the header spacing and dark mode contrast.",
              toolName: null,
              permissionId: null,
              tsMs: 100,
            },
          ],
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:open-settings-btn");
  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-mcp");
  await app.waitFor("id:builtin-mcp-card");
  await app.waitFor("id:copy-mcp-claude");
  await app.waitFor("id:copy-mcp-codex");
  await app.waitFor("id:copy-mcp-json");
  await app.press("id:copy-mcp-claude");
  await app.waitFor("Copied");
  await app.press("role:button[Close settings]");
  await app.waitFor("id:settings-dialog", { state: "gone" });

  // Open Comments tab in Inspector and trigger one-click Fix all
  await app.press("role:button[Comments]");
  await app.waitFor("id:fix-all-comments-btn");
  await app.press("id:fix-all-comments-btn");
  await app.waitFor("Fixed the header spacing and dark mode contrast.");
  await app.waitFor("Open (0)");
  await app.waitFor("Resolved (1)");
});

test("Settings custom agent and MCP server delete buttons require inline confirmation", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.getSettings": {
          ...CORE_MODULE_STUBS["DesignCore.getSettings"],
          customHarnesses: [
            {
              id: "custom-alpha",
              label: "Alpha Agent",
              command: "alpha-acp",
              args: [],
              env: {},
              injectMcp: true,
              enabled: true,
              defaultModel: "alpha/model-mini",
              icon: "terminal",
              modelPrefix: "alpha/",
            },
          ],
          mcpServers: [
            {
              id: "sample-mcp",
              name: "Sample Server",
              transport: "stdio",
              command: "node",
              args: ["server.js"],
              url: "",
              headers: {},
              env: {},
              enabled: true,
            },
          ],
        },
      },
    },
  });

  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-agents");
  await app.waitFor("id:settings-custom-agent-custom-alpha");
  await app.press("id:settings-custom-agent-delete-custom-alpha");
  expect(app.shows("id:settings-custom-agent-custom-alpha")).toBe(true);
  await app.press("role:button[Cancel Delete Alpha Agent]");
  expect(app.shows("id:settings-custom-agent-custom-alpha")).toBe(true);
  await app.press("id:settings-custom-agent-delete-custom-alpha");
  await app.press("id:settings-custom-agent-confirm-delete-custom-alpha");
  await app.waitFor("id:settings-custom-agent-custom-alpha", { state: "gone" });

  await app.press("id:settings-tab-mcp");
  await app.waitFor("id:settings-mcp-delete-sample-mcp");
  await app.press("id:settings-mcp-delete-sample-mcp");
  expect(app.shows("id:settings-mcp-confirm-delete-sample-mcp")).toBe(true);
  await app.press("role:button[Cancel Delete Sample Server]");
  expect(app.shows("id:settings-mcp-delete-sample-mcp")).toBe(true);
  await app.press("id:settings-mcp-delete-sample-mcp");
  await app.press("id:settings-mcp-confirm-delete-sample-mcp");
  await app.waitFor("id:settings-mcp-delete-sample-mcp", { state: "gone" });
});

test("Settings custom agent duplicate clones command, args, env, and model into a new entry", async () => {
  let savedSettings: Record<string, unknown> | null = null;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.getSettings": {
          ...CORE_MODULE_STUBS["DesignCore.getSettings"],
          customHarnesses: [
            {
              id: "custom-alpha",
              label: "Alpha Agent",
              command: "alpha-acp",
              args: ["acp", "--profile", "/tmp/alpha"],
              env: { ALPHA_MODE: "1" },
              injectMcp: false,
              enabled: true,
              defaultModel: "alpha/model-mini",
              icon: "antigravity",
              modelPrefix: "alpha/",
            },
          ],
        },
        "DesignCore.saveSettings": (next: Record<string, unknown>) => {
          savedSettings = next;
          return next;
        },
      },
    },
  });

  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-agents");
  await app.waitFor("id:settings-custom-agent-duplicate-custom-alpha");
  await app.press("id:settings-custom-agent-duplicate-custom-alpha");
  expect(app.value("label:Agent name")).toBe("Alpha Agent Copy");
  expect(app.value("label:Command")).toBe("alpha-acp");
  expect(app.value("label:Default model")).toBe("alpha/model-mini");
  await app.press("role:button[Done]");
  await app.waitFor("Alpha Agent Copy");
  await app.press("role:button[Save settings]");
  await app.waitFor("id:settings-dialog", { state: "gone" });
  const customList = ((savedSettings as { customHarnesses?: Array<Record<string, unknown>> } | null)?.customHarnesses) ?? [];
  expect(customList.length).toBe(2);
  expect(customList[1]?.label).toBe("Alpha Agent Copy");
  expect(customList[1]?.command).toBe("alpha-acp");
  expect(customList[1]?.args).toEqual(["acp", "--profile", "/tmp/alpha"]);
  expect(customList[1]?.env).toEqual({ ALPHA_MODE: "1" });
  expect(customList[1]?.icon).toBe("antigravity");
  expect(customList[1]?.injectMcp).toBe(false);
});
