import { expect, open, test } from "nsh/test";
import { parseInterruptedSystemNotice } from "../components/ChatTurnMeta";
import {
  assistantAlreadyShowsError,
  buildContinuePrompt,
  filterRedundantSystemErrors,
  isCreateNewScreensPrompt,
  isErrorOnlyAssistantText,
  shouldOfferContinueForMessage,
} from "../store/agent";
import { CORE_MODULE_STUBS, DESKTOP_OPTS, STUB_TURN_EVENTS } from "./helpers";

test("switching agents shows one pending context handoff and sends prior chat with the next turn", async () => {
  const requests: unknown[] = [];
  let complete = false;
  let steered = false;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpStartTurn": (...args: unknown[]) => {
          requests.push(args);
          return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
        },
        "DesignCore.acpNextBatch": () => ({ status: complete ? "completed" : "running", events: STUB_TURN_EVENTS }),
        "DesignCore.acpSteer": () => { steered = true; return true; },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Keep the sidebar narrow.");
  await app.press("role:button[Send]");
  await app.waitFor("Hello! How can I help you today?");
  await app.press("id:chat-model-trigger");
  await app.press("role:button[Claude Code]");
  await app.press("id:chat-model-backdrop");
  await app.waitFor("id:chat-handoff-pending >> text:Context handoff pending");
  expect(requests.length).toBe(1);
  await app.type("label:Ask the agent…", "Continue with the footer.");
  await app.press("role:button[Queue message]");
  await app.waitFor("id:chat-pending-queue >> text:Continue with the footer.");
  expect(requests.length).toBe(1);
  expect(steered).toBe(false);
  complete = true;
  await app.waitFor("id:chat-handoff >> text:Context handoff");
  expect(app.shows("id:chat-handoff-pending")).toBe(false);
  expect(requests.length).toBe(2);
  const request = JSON.stringify(requests[1]);
  expect(request).toContain("Keep the sidebar narrow.");
  expect(request).toContain("Hello! How can I help you today?");
  expect(request).toContain('"restartSession":true');
});

test("Queued message card aligns to composer width and strips Codex metadata warnings from replies", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpNextBatch": {
          status: "running",
          events: [
            {
              seq: 1,
              turnId: "turn-1",
              kind: "text",
              message:
                "Model metadata for `gpt-5-mini` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.Clean assistant reply.",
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
  await app.type("label:Ask the agent…", "First turn");
  await app.press("role:button[Send]");
  await app.waitFor("Clean assistant reply.");
  expect(app.texts().some((t) => t.includes("Model metadata for"))).toBe(false);

  await app.type("label:Ask the agent…", "Hello, what's the spacing on this card?");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:chat-pending-queue >> text:Hello, what's the spacing on this card?");

  const queueLayout = app.layout("id:chat-pending-queue");
  const composerLayout = app.layout("id:chat-composer-shell");
  if (!queueLayout || !composerLayout) throw new Error("Missing queue or composer layout");
  expect(Math.abs(queueLayout.x - composerLayout.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(queueLayout.width - composerLayout.width)).toBeLessThanOrEqual(2);

  await app.press("role:button[Remove queued message: Hello, what's the spacing on this card?]");
  await app.waitFor("id:chat-pending-queue", { state: "gone" });
});

test("each chat session remembers its own agent and switching back never triggers a bogus handoff", async () => {
  const claudeCatalog = {
    harness: "claude",
    harnessLabel: "Claude Code",
    live: true,
    models: [{ value: "default", name: "Default (recommended)" }],
    efforts: [{ value: "high", name: "High" }],
    currentModel: "default",
    currentEffort: "high",
  };
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpReadCatalogCache": [
          { harness: "claude", updatedAt: Date.now(), catalog: claudeCatalog },
        ],
        "DesignCore.acpProbeHarness": (_slug: string, harness: string) =>
          harness === "claude" ? claudeCatalog : CORE_MODULE_STUBS["DesignCore.acpProbeHarness"],
        "DesignCore.acpNextBatch": () => ({ status: "completed", events: STUB_TURN_EVENTS }),
      },
    },
  });
  await app.press("Starter iOS App");

  // Chat 1 runs with default agent (OpenCode / Big Pickle)
  await app.type("label:Ask the agent…", "First chat on OpenCode");
  await app.press("role:button[Send]");
  await app.waitFor("Hello! How can I help you today?");

  // Open Chat 2 and switch its agent to Claude Code
  await app.press("role:button[New chat]");
  await app.press("id:chat-model-trigger");
  await app.press("role:button[Claude Code]");
  await app.press("id:chat-model-backdrop");
  expect(app.shows("id:chat-handoff-pending")).toBe(false);
  expect(app.texts().some((t) => t === "Default")).toBe(true);
  expect(app.texts().some((t) => t.includes("Default ·") || t.includes("Default (recommended)"))).toBe(false);

  // Switch back to Chat 1 — must restore Chat 1's agent (OpenCode) with NO pending handoff!
  await app.press("role:button[Chat history]");
  await app.waitFor("History");
  await app.press("text:First chat on OpenCode >> nth=0");
  await app.waitFor("Hello! How can I help you today?");
  expect(app.shows("id:chat-handoff-pending")).toBe(false);
  expect(app.texts().some((t) => t.includes("Big Pickle") || t.includes("OpenCode"))).toBe(true);

  // Switch back to Chat 2 — must still remember Claude Code!
  await app.press("role:button[Chat history]");
  await app.waitFor("History");
  await app.press("text:New chat >> nth=0");
  expect(app.shows("id:chat-handoff-pending")).toBe(false);
  expect(app.texts().some((t) => t === "Default")).toBe(true);
  expect(app.texts().some((t) => t.includes("Default ·") || t.includes("Default (recommended)"))).toBe(false);
});

test("Continue button recovers from upstream error replies and preserves leading @frame context", async () => {
  expect(parseInterruptedSystemNotice("Turn cancelled.")).toEqual({ label: "Turn cancelled" });
  expect(parseInterruptedSystemNotice("Turn cancelled")).toEqual({ label: "Turn cancelled" });
  expect(parseInterruptedSystemNotice("Run interrupted · Run interrupted before provider start")).toEqual({
    label: "Run interrupted",
    detail: "Run interrupted before provider start",
  });
  expect(parseInterruptedSystemNotice("Error: connection reset")).toBeNull();
  expect(isErrorOnlyAssistantText("⚠ NOT_FOUND (code 404): Requested entity was not found.")).toBe(true);
  expect(isErrorOnlyAssistantText("Updated screen-1 successfully.")).toBe(false);
  expect(
    shouldOfferContinueForMessage(
      { id: "m2", role: "assistant", content: "⚠ NOT_FOUND (code 404): Requested entity was not found.", createdAt: "1", turnStatus: "done" },
      true,
    ),
  ).toBe(true);
  expect(
    shouldOfferContinueForMessage(
      { id: "m2", role: "assistant", content: "All done.", createdAt: "1", turnStatus: "done" },
      true,
    ),
  ).toBe(false);
  expect(
    buildContinuePrompt(
      [
        { id: "u1", role: "user", content: "@frame:screen-1 complere this screen", createdAt: "1" },
        { id: "a1", role: "assistant", content: "⚠ NOT_FOUND (code 404): Requested entity was not found.", createdAt: "2" },
      ],
      "a1",
    ),
  ).toBe("@frame:screen-1 continue");

  const prompts: string[] = [];
  let turnIndex = 0;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpStartTurn": (slug: string, harness: string, prompt: string) => {
          prompts.push(prompt);
          turnIndex += 1;
          return { turnId: `turn-${turnIndex}`, slug, harness, status: "running" };
        },
        "DesignCore.acpNextBatch": () => ({
          status: "completed",
          events: [
            {
              seq: 1,
              turnId: `turn-${turnIndex}`,
              kind: "text",
              message:
                turnIndex === 1
                  ? "⚠ NOT_FOUND (code 404): Requested entity was not found."
                  : "Finished screen-1 cleanly.",
              toolName: null,
              permissionId: null,
              tsMs: 100,
            },
          ],
        }),
      },
    },
  });

  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.type("label:Ask the agent…", "complete this screen");
  await app.press("role:button[Send]");
  await app.waitFor("id:chat-continue-turn");
  expect(prompts.length).toBe(1);

  await app.press("id:chat-continue-turn");
  await app.waitFor("Finished screen-1 cleanly.");
  expect(prompts.length).toBe(2);
  expect(prompts[1]).toBe("@frame:ios-home continue");
  expect(app.shows("id:chat-continue-turn")).toBe(false);
});

test("Squad additive creation routes to Lead Architect and Squad roster shows custom account badges", async () => {
  expect(isCreateNewScreensPrompt("create 2 more screens", [])).toBe(true);
  expect(isCreateNewScreensPrompt("no I mean create more screens", [])).toBe(true);
  expect(isCreateNewScreensPrompt("add a settings screen", [])).toBe(true);
  expect(isCreateNewScreensPrompt("polish all screens", [])).toBe(false);
  expect(isCreateNewScreensPrompt("make all screens darker", [])).toBe(false);
  expect(isCreateNewScreensPrompt("create a new modal", ["screen-1"])).toBe(false);

  const started: Array<{ harness: string; prompt: string }> = [];
  let seqId = 0;
  let cancelled = false;
  const customWork = {
    id: "antigravity-work",
    label: "Work",
    command: "agy",
    available: true,
    detail: "Custom",
    custom: true,
    icon: "antigravity",
  };
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpListHarnesses": [
          ...CORE_MODULE_STUBS["DesignCore.acpListHarnesses"],
          customWork,
        ],
        "DesignCore.getSettings": {
          ...CORE_MODULE_STUBS["DesignCore.getSettings"],
          customHarnesses: [{ id: "antigravity-work", label: "Work", command: "agy", icon: "antigravity" }],
        },
        "DesignCore.acpStartTurn": (slug: string, harness: string, prompt: string) => {
          started.push({ harness, prompt });
          seqId += 1;
          return { turnId: `turn-${seqId}`, slug, harness, status: "running" };
        },
        "DesignCore.acpCancelTurn": () => {
          cancelled = true;
          return null;
        },
        "DesignCore.acpNextBatch": () => ({ status: cancelled && seqId === 1 ? "cancelled" : "running", events: [] }),
      },
    },
  });

  await app.press("Starter iOS App");
  await app.press("id:chat-squad-trigger");
  await app.waitFor("id:chat-squad-popover");
  await app.press("id:squad-enable-toggle");
  await app.press("id:squad-slot-0");
  await app.press("role:button[Work]");
  await app.press("id:chat-squad-backdrop");

  // 1) Additive prompt on a multi-frame project must route to Lead Architect (Additive), NOT edit existing frames!
  await app.type("label:Ask the agent…", "create 2 more screens");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Stop turn]");
  expect(started.length).toBe(1);
  expect(started[0]?.prompt).toContain("Phase 1 Lead Architect (Additive)");
  expect(started[0]?.prompt).toContain("DO NOT overwrite, delete, or replace these");

  // Cancel and verify Turn cancelled divider, composer Play CTA, custom badges in model picker + handoff, and Squad roster!
  await app.press("role:button[Stop turn]");
  await app.waitFor("id:chat-turn-interrupted >> text:Turn cancelled");
  await app.waitFor("id:chat-continue-turn");
  await app.press("id:chat-model-trigger");
  await app.press("role:button[Work]");
  await app.waitFor("id:chat-model-row-badge-0 >> text:WO");
  await app.press("id:chat-model-backdrop");
  await app.waitFor("id:chat-handoff-to-badge >> text:WO");
  await app.type("label:Ask the agent…", "polish all screens");
  expect(app.shows("id:chat-continue-turn")).toBe(false);
  await app.press("role:button[Send]");
  await app.waitFor("id:chat-squad-roster");
  expect(app.shows("id:squad-player-badge-0")).toBe(true);
  expect(app.shows("id:squad-player-badge-0 >> text:WO")).toBe(true);
});

test("suppresses redundant system Error card when assistant already displayed the error", async () => {
  const authError = "Failed to authenticate: OAuth session expired and could not be refreshed";
  expect(assistantAlreadyShowsError(authError, authError)).toBe(true);
  expect(assistantAlreadyShowsError(`⚠ ${authError}.`, authError)).toBe(true);
  expect(assistantAlreadyShowsError(authError, `ACP prompt failed: ${authError}`)).toBe(true);
  expect(assistantAlreadyShowsError("", authError)).toBe(false);
  expect(assistantAlreadyShowsError("Updated screen-1 cleanly.", "Connection reset")).toBe(false);

  const filtered = filterRedundantSystemErrors([
    { id: "u1", role: "user", content: "Fix login", createdAt: "1" },
    { id: "a1", role: "assistant", content: authError, createdAt: "2", turnStatus: "failed" },
    { id: "s1", role: "system", content: `Error: ${authError}`, createdAt: "3" },
    { id: "a2", role: "assistant", content: "", createdAt: "4", turnStatus: "failed" },
    { id: "s2", role: "system", content: "Error: Connection reset", createdAt: "5" },
    { id: "s3", role: "system", content: "Error: Connection reset", createdAt: "6" },
    { id: "s4", role: "system", content: "Turn cancelled", createdAt: "7" },
  ]);
  expect(filtered.map((m) => m.id)).toEqual(["u1", "a1", "a2", "s2", "s4"]);

  let turnIndex = 0;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpStartTurn": (slug: string, harness: string) => {
          turnIndex += 1;
          return { turnId: `turn-${turnIndex}`, slug, harness, status: "running" };
        },
        "DesignCore.acpNextBatch": () => {
          if (turnIndex === 1) {
            return {
              status: "failed",
              events: [
                { seq: 1, turnId: "turn-1", kind: "text", message: authError, toolName: null, permissionId: null, tsMs: 100 },
                { seq: 2, turnId: "turn-1", kind: "error", message: authError, toolName: null, permissionId: null, tsMs: 120 },
              ],
            };
          }
          return {
            status: "failed",
            events: [
              { seq: 1, turnId: "turn-2", kind: "error", message: "Connection reset by peer", toolName: null, permissionId: null, tsMs: 200 },
            ],
          };
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Create a login screen");
  await app.press("role:button[Send]");
  await app.waitFor(authError);
  await app.waitFor("id:chat-continue-turn");
  expect(app.texts().some((t) => t.startsWith("Error: Failed to authenticate"))).toBe(false);

  // Pure error turn without prior assistant text still displays the Error card.
  await app.press("role:button[New chat]");
  await app.type("label:Ask the agent…", "Retry login screen");
  await app.press("role:button[Send]");
  await app.waitFor("Error: Connection reset by peer");
});
