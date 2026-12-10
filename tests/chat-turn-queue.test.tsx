import { expect, open, test } from "nsh/test";
import { CORE_MODULE_STUBS, DESKTOP_OPTS, STUB_TURN_EVENTS } from "./helpers";

test("General settings choose how follow-ups behave during a turn", async () => {
  let cancelled = false;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.saveSettings": (settings: Record<string, unknown>) => settings,
        "DesignCore.acpNextBatch": { status: "running", events: STUB_TURN_EVENTS },
        "DesignCore.acpCancelTurn": () => { cancelled = true; },
      },
    },
  });
  await app.press("id:open-settings-btn");
  await app.waitFor("Guide the active agent mid-turn when you send a follow-up.");
  await app.press("label:Follow-up messages");
  await app.press("text:Queue");
  await app.waitFor("Wait for the current turn to finish before sending follow-ups.");
  await app.press("role:button[Save settings]");
  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Start an edit");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Stop turn]");
  expect(app.shows("id:chat-busy-mode")).toBe(false);
  await app.type("label:Ask the agent…", "A second edit");
  await app.press("role:button[Queue message]");
  await app.waitFor("id:chat-pending-queue >> text:A second edit");
  expect(cancelled).toBe(false);
});

test("a new chat queues its follow-up behind the turn in the previous chat", async () => {
  const requests: unknown[][] = [];
  let finishedTurns = 0;
  let steered = false;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: { "lane/core": {
      ...CORE_MODULE_STUBS,
      "DesignCore.acpStartTurn": (...args: unknown[]) => {
        requests.push(args);
        return CORE_MODULE_STUBS["DesignCore.acpStartTurn"];
      },
      "DesignCore.acpNextBatch": () => ({ status: requests.length <= finishedTurns ? "completed" : "running", events: STUB_TURN_EVENTS }),
      "DesignCore.acpSteer": () => { steered = true; return true; },
    } },
  });
  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Work in the first chat");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Stop turn]");
  await app.press("role:button[New chat]");
  await app.type("label:Ask the agent…", "Work in the next chat");
  expect(app.shows("role:button[Queue message]")).toBe(true);
  await app.press("role:button[Queue message]");
  await app.waitFor("id:chat-pending-queue >> text:Work in the next chat");
  await app.type("label:Ask the agent…", "Review this afterward");
  await app.press("role:button[Queue message]");
  await app.waitFor("id:chat-pending-queue >> text:Review this afterward");
  expect(requests.length).toBe(1);
  expect(steered).toBe(false);
  finishedTurns = 1;
  await app.waitUntil(() => requests.length === 2);
  expect(requests[0][4] === requests[1][4]).toBe(false);
  expect(String(requests[1][2])).toContain("Work in the next chat");
  finishedTurns = 2;
  await app.waitUntil(() => requests.length === 3);
  expect(requests[2][4]).toBe(requests[1][4]);
  expect(String(requests[2][2])).toContain("Review this afterward");
});
