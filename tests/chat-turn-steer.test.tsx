import { expect, open, test } from "nsh/test";
import { CORE_MODULE_STUBS, DESKTOP_OPTS } from "./helpers";

test("file summaries use the finished turn's saved changes", async () => {
  let turn = 1;
  let completed = false;
  const statusEvent = (seq: number, toolName: string, message: string) => ({
    seq, turnId: "turn-1", kind: "status", toolName, message, tsMs: 1732500000000,
  });
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: { "lane/core": {
      ...CORE_MODULE_STUBS,
      "DesignCore.acpNextBatch": () => ({ status: completed ? "completed" : "running", events: [
        statusEvent(1, "change", "[change] pages/attempted.html"),
        statusEvent(2, "phase", `Checking edit ${turn}`),
        ...(completed ? [
          statusEvent(3, "checkpoint", "Project changes saved"),
          statusEvent(4, "change", "[change] pages/ios-home.html"),
        ] : []),
      ] }),
    } },
  });
  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Make the first edit");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Agent activity]");
  await app.press("role:button[Agent activity]");
  await app.waitFor("Checking edit 1");
  expect(app.shows("id:chat-turn-changes")).toBe(false);

  completed = true;
  await app.waitFor("text:1 file changed · ios-home.html");
  completed = false;
  turn = 2;
  await app.type("label:Ask the agent…", "Look at the next change");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Stop turn]");
  await app.waitFor("role:button[Agent activity] >> nth=1");
  await app.press("role:button[Agent activity] >> nth=1");
  await app.waitFor("Checking edit 2");
  expect(app.texts().filter((text) => text === "1 file changed · ios-home.html")).toHaveLength(1);
});

test("Command-Enter queues while Steer sends guidance without cancelling", async () => {
  let cancelled = false;
  let steeringId: number | undefined;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpCancelTurn": () => { cancelled = true; },
        "DesignCore.acpSteer": (_turn: string, id: number, _text: string) => { steeringId = id; return true; },
        "DesignCore.acpNextBatch": (_turn: string, seq: number) => ({ status: "running", events: steeringId && seq === 0 ? [{
          seq: 1, kind: "status", toolName: "steerInjected", message: String(steeringId),
        }] : [] }),
      },
    },
  });
  await app.press("Starter iOS App");
  await app.type("label:Ask the agent…", "Start an edit");
  await app.press("role:button[Send]");
  await app.waitFor("role:button[Stop turn]");
  await app.type("label:Ask the agent…", "Queue this afterward");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:chat-pending-queue >> text:Queue this afterward");
  await app.type("label:Ask the agent…", "Use a tighter layout");
  await app.press("role:button[Send]");
  await app.waitFor("id:steered-message");
  expect(app.shows("text:Use a tighter layout")).toBe(true);
  expect(cancelled).toBe(false);
});
