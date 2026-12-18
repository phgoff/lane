import { expect, open, test } from "nsh/test";
import { CORE_MODULE_STUBS, DESKTOP_OPTS, TEST_STARTER_PROJECT } from "./helpers";

test("ProjectList and Workspace open project folder actions open the project directory", async () => {
  const openedPaths: string[] = [];
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.openInBrowser": (target: string) => {
          openedPaths.push(target);
          return true;
        },
      },
    },
  });

  await app.waitFor("id:project-actions-starter-ios-app");
  await app.press("id:project-actions-starter-ios-app");
  await app.waitFor("id:project-open-folder-starter-ios-app");
  await app.press("id:project-open-folder-starter-ios-app");
  await app.waitUntil(() => openedPaths.length === 1);
  expect(openedPaths).toEqual([TEST_STARTER_PROJECT.projectDir]);

  await app.press("Starter iOS App");
  await app.waitFor("id:open-project-folder-btn");
  await app.press("id:open-project-folder-btn");
  await app.waitUntil(() => openedPaths.length === 2);
  expect(openedPaths).toEqual([TEST_STARTER_PROJECT.projectDir, TEST_STARTER_PROJECT.projectDir]);
});

test("Live preview refresh reloads project caches without exiting preview", async () => {
  let revisionReads = 0;
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.projectFileRevisions": () => {
          revisionReads += 1;
          return { "pages/ios-home.html": `rev-${revisionReads}` };
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:tool-play");
  await app.press("id:tool-play");
  await app.waitFor("id:live-preview-stage");
  await app.waitFor("id:preview-refresh");
  const readsBefore = revisionReads;
  await app.press("id:preview-refresh");
  await app.waitUntil(() => revisionReads > readsBefore);
  expect(app.shows("id:live-preview-stage")).toBe(true);
});

test("Multi-frame hide and lock actions apply to every selected frame at once", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.shiftKeyHeld": true,
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("id:frame-header-ios-home");
  await app.waitFor("id:frame-header-web-page");

  await app.press("id:layer-tree-frame-ios-home >> text:iOS home");
  await app.press("id:layer-tree-frame-web-page >> text:Web page");

  await app.press("id:frame-more-ios-home");
  await app.waitFor("text:Lock 2 frames");
  await app.press("text:Lock 2 frames");

  await app.press("id:frame-more-ios-home");
  await app.waitFor("text:Unlock 2 frames");
  await app.waitFor("text:Hide 2 frames");
  await app.press("text:Hide 2 frames");

  await app.waitFor("id:frame-header-ios-home", { state: "gone" });
  await app.waitFor("id:frame-header-web-page", { state: "gone" });
  expect(app.shows("id:frame-header-desktop-app")).toBe(true);
});

test("Chat copy CTA shows animated Copied feedback when pressed", async () => {
  const history = JSON.stringify({
    activeSessionId: "sess-copy",
    sessions: [
      {
        id: "sess-copy",
        title: "Copy check",
        createdAt: "2026-11-25T01:00:00Z",
        updatedAt: "2026-11-25T01:00:00Z",
        archived: false,
        messages: [
          { id: "u-1", role: "user", content: "Hello Lane", createdAt: "2026-11-25T01:00:00Z" },
          { id: "a-1", role: "assistant", content: "Run this:\n\n```bash\nmkdir -p assets/logos\n```", createdAt: "2026-11-25T01:00:01Z" },
        ],
      },
    ],
  });
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.loadChatHistory": history,
      },
    },
  });

  await app.press("Starter iOS App");
  await app.waitFor("id:chat-copy-reply-a-1");
  await app.waitFor("role:button[Copy code]");
  expect(app.shows("text:Copied")).toBe(false);
  await app.press("id:chat-copy-reply-a-1");
  await app.waitFor("text:Copied");
});

test("Frame header top-right Play button opens live preview on that frame", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.press("Starter iOS App");
  await app.waitFor("id:frame-preview-web-page");
  await app.press("id:frame-preview-web-page");
  await app.waitFor("id:live-preview-stage");
  expect(app.shows("id:live-preview-stage")).toBe(true);
});
