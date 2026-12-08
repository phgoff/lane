import { expect, open, test } from "nsh/test";

test("a busy capture timer retains both frames and captures the latest edit", async () => {
  const requests: unknown[][] = [];
  const app = await open("./queue-entry.tsx", {
    clock: {},
    modules: {
      "lane/core": {
        "DesignCore.snapshotCaptureFrame": (...args: unknown[]) => { requests.push(args); },
      },
    },
  });
  await app.press("Capture frames");
  await app.wait(1000);
  expect(requests).toEqual([
    ["project", "home", "new", "light"],
    ["project", "cart", "first", "light"],
  ]);
});
