import { expect, open, test } from "nsh/test";
import { deriveSessionContextSnapshot, inferModelContextSize } from "../store/usage";
import type { ChatMessage } from "../types";
import { CORE_MODULE_STUBS, DESKTOP_OPTS } from "./helpers";

function makeAssistantMessage(
  id: string,
  content: string,
  extra?: Partial<ChatMessage>,
): ChatMessage {
  return {
    id,
    role: "assistant",
    content,
    createdAt: "2026-12-07T00:00:00Z",
    turnStatus: "done",
    ...extra,
  };
}

function makeUserMessage(id: string, content: string): ChatMessage {
  return {
    id,
    role: "user",
    content,
    createdAt: "2026-12-07T00:00:00Z",
  };
}

test("deriveSessionContextSnapshot handles post-compaction filtering, contextSize fallback, 400k 1M cap, and threshold levels", () => {
  // Empty session with unknown model falls back to 220k threshold and normal level.
  const empty = deriveSessionContextSnapshot([], "custom/unknown-model");
  expect(empty.usedTokens).toBe(0);
  expect(empty.maxTokens).toBeUndefined();
  expect(empty.percentUsed).toBeUndefined();
  expect(empty.autoCompactThresholdTokens).toBe(220_000);
  expect(empty.level).toBe("normal");
  expect(empty.totals.turnsSinceCompaction).toBe(0);

  // Model context window inference covers Claude 200k/1M, Gemini 1M, GPT-5/Codex 400k, Grok 256k.
  expect(inferModelContextSize("claude-sonnet-4-6")).toBe(200_000);
  expect(inferModelContextSize("claude-sonnet-4-6-1m")).toBe(1_000_000);
  expect(inferModelContextSize("opencode/gemini-2.5-pro")).toBe(1_000_000);
  expect(inferModelContextSize("gpt-5.4")).toBe(400_000);
  expect(inferModelContextSize("grok-4")).toBe(256_000);
  expect(inferModelContextSize("unknown")).toBeUndefined();

  // 200k model fallback when usage omits contextSize: normal (<75%), warning (>=75%), critical (>=90%).
  const normal200k = deriveSessionContextSnapshot(
    [
      makeUserMessage("u1", "First"),
      makeAssistantMessage("a1", "Done", {
        usage: { inputTokens: 50_000, outputTokens: 2_000, cachedReadTokens: 30_000, contextUsed: 80_000 },
      }),
    ],
    "claude-sonnet-4-6",
  );
  expect(normal200k.maxTokens).toBe(200_000);
  expect(normal200k.percentUsed).toBe(40);
  expect(normal200k.autoCompactThresholdTokens).toBe(160_000);
  expect(normal200k.autoCompactThresholdPct).toBe(80);
  expect(normal200k.level).toBe("normal");
  expect(normal200k.totals.turnsSinceCompaction).toBe(1);
  expect(normal200k.totals.cacheHitPct).toBe(38);

  const warning200k = deriveSessionContextSnapshot(
    [makeAssistantMessage("a1", "Done", { usage: { contextUsed: 150_000 } })],
    "claude-sonnet-4-6",
  );
  expect(warning200k.percentUsed).toBe(75);
  expect(warning200k.level).toBe("warning");

  const critical200k = deriveSessionContextSnapshot(
    [makeAssistantMessage("a1", "Done", { usage: { contextUsed: 180_000 } })],
    "claude-sonnet-4-6",
  );
  expect(critical200k.percentUsed).toBe(90);
  expect(critical200k.level).toBe("critical");

  // Explicit usage.contextSize overrides model inference.
  const explicitSize = deriveSessionContextSnapshot(
    [makeAssistantMessage("a1", "Done", { usage: { contextUsed: 80_000, contextSize: 100_000 } })],
    "opencode/gemini-2.5-pro",
  );
  expect(explicitSize.maxTokens).toBe(100_000);
  expect(explicitSize.percentUsed).toBe(80);
  expect(explicitSize.autoCompactThresholdTokens).toBe(80_000);
  expect(explicitSize.level).toBe("warning");

  // 1M models cap auto-compact threshold at 400k (40%), triggering warning at 0.9*400k and critical at 1.1*400k.
  const normal1M = deriveSessionContextSnapshot(
    [makeAssistantMessage("a1", "Done", { usage: { contextUsed: 300_000 } })],
    "opencode/gemini-2.5-pro",
  );
  expect(normal1M.maxTokens).toBe(1_000_000);
  expect(normal1M.autoCompactThresholdTokens).toBe(400_000);
  expect(normal1M.autoCompactThresholdPct).toBe(40);
  expect(normal1M.level).toBe("normal");

  const warning1M = deriveSessionContextSnapshot(
    [makeAssistantMessage("a1", "Done", { usage: { contextUsed: 365_000 } })],
    "opencode/gemini-2.5-pro",
  );
  expect(warning1M.level).toBe("warning");

  const critical1M = deriveSessionContextSnapshot(
    [makeAssistantMessage("a1", "Done", { usage: { contextUsed: 445_000 } })],
    "opencode/gemini-2.5-pro",
  );
  expect(critical1M.level).toBe("critical");

  // Post-compaction filtering ignores older turns and excludes still-running turns from turnsSinceCompaction.
  const compactedMessages: ChatMessage[] = [
    makeUserMessage("u1", "Old question"),
    makeAssistantMessage("a1", "Old answer", {
      usage: {
        inputTokens: 120_000,
        outputTokens: 6_000,
        contextUsed: 170_000,
        contextSize: 200_000,
        cost: { amount: 0.9, currency: "USD" },
      },
    }),
    {
      id: "cmp-divider-1",
      role: "system",
      content: "",
      createdAt: "2026-12-07T00:01:00Z",
      compaction: { id: "cmp-1", mode: "manual", beforeTokens: 170_000, afterTokens: 900, summary: "Summary" },
    },
    makeUserMessage("u2", "New question"),
    makeAssistantMessage("a2", "New answer", {
      usage: {
        inputTokens: 12_000,
        outputTokens: 1_500,
        cachedReadTokens: 12_000,
        thoughtTokens: 800,
        contextUsed: 24_000,
        contextSize: 200_000,
        cost: { amount: 0.08, currency: "USD" },
      },
    }),
    makeAssistantMessage("a3-running", "Streaming…", { turnStatus: "running" }),
  ];

  const postCompact = deriveSessionContextSnapshot(compactedMessages, "claude-sonnet-4-6", "cmp-divider-1");
  expect(postCompact.usedTokens).toBe(24_000);
  expect(postCompact.percentUsed).toBe(12);
  expect(postCompact.level).toBe("normal");
  expect(postCompact.totals.turnsSinceCompaction).toBe(1);
  expect(postCompact.totals.inputTokens).toBe(12_000);
  expect(postCompact.totals.outputTokens).toBe(1_500);
  expect(postCompact.totals.thoughtTokens).toBe(800);
  expect(postCompact.totals.cacheHitPct).toBe(50);
  expect(postCompact.totals.cost).toEqual({ amount: 0.08, currency: "USD" });

  // Immediately after compaction (no post-divider messages), usedTokens drops to 0.
  const rightAfterCompact = deriveSessionContextSnapshot(
    compactedMessages.slice(0, 3),
    "claude-sonnet-4-6",
    "cmp-divider-1",
  );
  expect(rightAfterCompact.usedTokens).toBe(0);
  expect(rightAfterCompact.totals.turnsSinceCompaction).toBe(0);
});

test("ChatContextMeter renders restrained popover with telemetry and auto-compact toggle, with no Long thread banner", async () => {
  let savedAutoCompact: unknown;
  const savedHistory = JSON.stringify({
    activeSessionId: "chat-meter-1",
    sessions: [
      {
        id: "chat-meter-1",
        title: "Typography polish",
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:02:00Z",
        archived: false,
        agent: { harness: "opencode", modelId: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
        messages: [
          makeUserMessage("u1", "Tighten the header spacing"),
          makeAssistantMessage("a1", "Updated the header spacing.", {
            usage: { inputTokens: 30_000, outputTokens: 2_000, contextUsed: 64_000, contextSize: 200_000 },
          }),
          makeUserMessage("u2", "Refine dark mode contrast"),
          makeAssistantMessage("a2", "Refined dark mode tokens.", {
            usage: {
              inputTokens: 50_000,
              outputTokens: 6_000,
              cachedReadTokens: 50_000,
              thoughtTokens: 4_000,
              contextUsed: 156_000,
              contextSize: 200_000,
              cost: { amount: 0.42, currency: "USD" },
            },
          }),
        ],
      },
    ],
  });

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.loadChatHistory": savedHistory,
        "DesignCore.saveSettings": (settings: Record<string, unknown>) => {
          savedAutoCompact = settings.autoCompact;
          return settings;
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-context-meter-trigger");
  // Warning level (>=75%) surfaces compact percentage next to ring, never an inline Long thread banner.
  await app.waitFor("id:chat-context-meter-trigger >> text:78%");
  expect(app.shows("id:chat-high-context-banner")).toBe(false);
  expect(app.texts().some((t) => t.includes("Long thread"))).toBe(false);

  // Opening the popover shows context bar, threshold caption, telemetry breakdown, and actions.
  await app.press("id:chat-context-meter-trigger");
  await app.waitFor("id:chat-context-meter-popover");
  expect(app.shows("id:chat-context-meter-popover >> text:78% · 156k / 200k")).toBe(true);
  expect(app.shows("id:chat-context-meter-popover >> text:Auto-compacts at 80% (160k)")).toBe(true);
  expect(app.shows("id:chat-context-meter-popover >> text:80k / 8k")).toBe(true);
  expect(app.shows("id:chat-context-meter-popover >> text:50%")).toBe(true);
  expect(app.shows("id:chat-context-meter-popover >> text:4k")).toBe(true);
  expect(app.shows("id:chat-context-meter-popover >> text:$0.42")).toBe(true);
  expect(app.enabled("id:chat-context-compact")).toBe(true);
  expect(app.enabled("id:chat-context-continue")).toBe(true);

  // Toggling Auto-compact off persists autoCompact: false and updates the caption immediately.
  await app.press("id:chat-context-autocompact-switch");
  await app.waitFor("id:chat-context-meter-popover >> text:Auto-compact off");
  await app.waitUntil(() => savedAutoCompact === false);
});

test("/compact inserts ChatCompactionDivider, resets ACP chat session, and sends handoffSummary on next turn", async () => {
  const resetCalls: unknown[][] = [];
  const startCalls: unknown[][] = [];
  const savedHistory = JSON.stringify({
    activeSessionId: "chat-compact-1",
    sessions: [
      {
        id: "chat-compact-1",
        title: "Navigation polish",
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:02:00Z",
        archived: false,
        messages: [
          makeUserMessage("u1", "Update navigation bar"),
          makeAssistantMessage("a1", "Updated top nav padding.", {
            changes: [{ path: "pages/ios-home.html", action: "edited" }],
            usage: { contextUsed: 80_000, contextSize: 200_000 },
          }),
          makeUserMessage("u2", "Check tab bar icons"),
          makeAssistantMessage("a2", "Aligned tab bar icon sizing.", {
            usage: { contextUsed: 120_000, contextSize: 200_000 },
          }),
        ],
      },
    ],
  });

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.loadChatHistory": savedHistory,
        "DesignCore.acpResetChatSession": (...args: unknown[]) => {
          resetCalls.push(args);
        },
        "DesignCore.acpStartTurn": (...args: unknown[]) => {
          startCalls.push(args);
          return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-context-meter-trigger");

  // Run /compact with a focus note.
  await app.type("label:Ask the agent…", "/compact Focus on navigation hierarchy");
  await app.press("role:button[Send]");

  await app.waitFor("id:chat-compaction-divider");
  await app.waitUntil(() => resetCalls.length === 1);
  expect(resetCalls[0]).toEqual(["starter-ios-app", "chat-compact-1"]);
  expect(app.texts().some((t) => t.startsWith("Context compacted · 120k to "))).toBe(true);
  // Context meter hides once usedTokens resets to 0 post-compaction.
  expect(app.shows("id:chat-context-meter-trigger")).toBe(false);

  // Expanding the divider discloses the deterministic compaction summary.
  await app.press("id:chat-compaction-toggle");
  await app.waitFor("id:chat-compaction-summary");
  expect(app.texts().some((t) => t.includes("Focus: Focus on navigation hierarchy"))).toBe(true);
  expect(app.texts().some((t) => t.includes("pages/ios-home.html"))).toBe(true);

  // Compacting again immediately (< 2 turns since compaction) is blocked cleanly via toast.
  await app.type("label:Ask the agent…", "/compact");
  await app.press("role:button[Send]");
  await app.waitFor("id:workspace-toast >> text:At least 2 turns needed before compacting.");
  expect(app.count("id:chat-compaction-divider")).toBe(1);

  // Next user turn restarts the ACP session and forwards handoffSummary.
  await app.clear("label:Ask the agent…");
  await app.type("label:Ask the agent…", "Tighten the tab bar spacing");
  await app.press("role:button[Send]");
  await app.waitUntil(() => startCalls.length === 1);
  const startPayload = JSON.stringify(startCalls[0]);
  expect(startPayload).toContain('"restartSession":true');
  expect(startPayload).toContain("Focus: Focus on navigation hierarchy");
});

test("Continue in new thread creates a fresh session seeded with the compacted handoff summary", async () => {
  const startCalls: unknown[][] = [];
  const savedHistory = JSON.stringify({
    activeSessionId: "chat-orig",
    sessions: [
      {
        id: "chat-orig",
        title: "Checkout flow audit",
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:02:00Z",
        archived: false,
        messages: [
          makeUserMessage("u1", "Audit the checkout hierarchy"),
          makeAssistantMessage("a1", "Simplified the pricing summary card.", {
            usage: { contextUsed: 96_000, contextSize: 200_000 },
          }),
        ],
      },
    ],
  });

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.loadChatHistory": savedHistory,
        "DesignCore.acpStartTurn": (...args: unknown[]) => {
          startCalls.push(args);
          return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("Simplified the pricing summary card.");

  await app.press("id:chat-context-meter-trigger");
  await app.waitFor("id:chat-context-continue");
  await app.press("id:chat-context-continue");

  // New thread renders only the carried compaction divider (older thread stays intact in History).
  await app.waitFor("id:chat-compaction-divider");
  expect(app.texts()).not.toContain("Simplified the pricing summary card.");

  await app.press("role:button[Chat history]");
  await app.waitFor("2 threads");
  await app.press("role:button[Back to chat]");

  // First message in the new thread uses a fresh chatId, restartSession: true, and carried handoffSummary.
  await app.type("label:Ask the agent…", "Now polish the confirmation sheet");
  await app.press("role:button[Send]");
  await app.waitUntil(() => startCalls.length === 1);
  expect(startCalls[0]?.[4]).not.toBe("chat-orig");
  const payload = JSON.stringify(startCalls[0]);
  expect(payload).toContain('"restartSession":true');
  expect(payload).toContain("Simplified the pricing summary card.");
});

test("pre-send auto-compact triggers automatically before the next message after crossing threshold", async () => {
  const resetCalls: unknown[][] = [];
  const startCalls: unknown[][] = [];
  let turnIndex = 0;

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpResetChatSession": (...args: unknown[]) => {
          resetCalls.push(args);
        },
        "DesignCore.acpStartTurn": (...args: unknown[]) => {
          turnIndex += 1;
          startCalls.push(args);
          return { ...CORE_MODULE_STUBS["DesignCore.acpStartTurn"], turnId: `turn-${turnIndex}` };
        },
        "DesignCore.acpNextBatch": () => {
          if (turnIndex === 1) {
            return {
              status: "completed",
              events: [
                {
                  seq: 1,
                  turnId: "turn-1",
                  kind: "status",
                  toolName: "usage",
                  message: JSON.stringify({
                    inputTokens: 150_000,
                    outputTokens: 6_000,
                    contextUsed: 170_000,
                    contextSize: 200_000,
                  }),
                  permissionId: null,
                  tsMs: 100,
                },
                {
                  seq: 2,
                  turnId: "turn-1",
                  kind: "text",
                  message: "Finished heavy layout audit.",
                  toolName: null,
                  permissionId: null,
                  tsMs: 120,
                },
              ],
            };
          }
          return {
            status: "completed",
            events: [
              {
                seq: 1,
                turnId: "turn-2",
                kind: "text",
                message: "Applied dark mode polish cleanly.",
                toolName: null,
                permissionId: null,
                tsMs: 200,
              },
            ],
          };
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Run heavy layout audit");
  await app.press("role:button[Send]");
  await app.waitFor("Finished heavy layout audit.");

  // Threshold crossed (170k >= 160k): meter marks pending pre-send compaction.
  await app.waitFor("id:chat-context-meter-trigger >> text:85%");
  await app.press("id:chat-context-meter-trigger");
  await app.waitFor("id:chat-context-meter-popover >> text:Will compact before your next message");
  await app.keyboard.press("Escape");

  // Sending the next turn auto-compacts first, resets ACP session, and forwards handoffSummary.
  await app.type("label:Ask the agent…", "Add dark mode polish");
  await app.press("role:button[Send]");
  await app.waitFor("Applied dark mode polish cleanly.");
  await app.waitFor("id:chat-compaction-divider");
  expect(resetCalls.length).toBe(1);
  expect(startCalls.length).toBe(2);
  const secondTurnPayload = JSON.stringify(startCalls[1]);
  expect(secondTurnPayload).toContain('"restartSession":true');
  expect(secondTurnPayload).toContain("Finished heavy layout audit.");
});

test("native ACP compaction status event records ChatCompactionDivider without queuing duplicate auto-compact", async () => {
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
              toolName: "compaction",
              toolStatus: "in_progress",
              message: "in_progress",
              permissionId: null,
              tsMs: 50,
            },
            {
              seq: 2,
              turnId: "turn-1",
              kind: "status",
              toolName: "compaction",
              toolStatus: "completed",
              message: "completed",
              meta: JSON.stringify({ beforeTokens: 180_000, afterTokens: 24_000 }),
              detail: "Native agent summary of prior turns.",
              permissionId: null,
              tsMs: 100,
            },
            {
              seq: 3,
              turnId: "turn-1",
              kind: "text",
              message: "Continued cleanly after native compaction.",
              toolName: null,
              permissionId: null,
              tsMs: 150,
            },
          ],
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Continue designing");
  await app.press("role:button[Send]");
  await app.waitFor("Continued cleanly after native compaction.");
  await app.waitFor("id:chat-compaction-divider");
  expect(app.texts()).toContain("Context compacted · 180k to 24k");
  await app.press("id:chat-compaction-toggle");
  await app.waitFor("id:chat-compaction-summary >> text:Native agent summary of prior turns.");
});
