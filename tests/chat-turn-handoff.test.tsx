import { expect, open, test } from "nsh/test";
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
