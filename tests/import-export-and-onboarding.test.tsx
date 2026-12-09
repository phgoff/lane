import { expect, open, test } from "nsh/test";
import { CORE_MODULE_STUBS, DESKTOP_OPTS } from "./helpers";

const UNAVAILABLE_HARNESSES = [
  { id: "claude", label: "Claude Code", command: "claude-agent-acp", available: false, custom: false, resolvedPath: null },
  { id: "codex", label: "Codex", command: "codex-acp", available: false, custom: false, resolvedPath: null },
  { id: "opencode", label: "OpenCode", command: "opencode acp", available: false, custom: false, resolvedPath: null },
  { id: "antigravity", label: "Antigravity", command: "agy acp", available: false, custom: false, resolvedPath: null },
];

test("AgentSetupBanner stays hidden when at least one CLI is available", async () => {
  const app = await open("../App.tsx", DESKTOP_OPTS);
  await app.waitFor("Starter iOS App");
  expect(app.shows("id:agent-setup-banner")).toBe(false);
});

test("AgentSetupBanner appears when zero CLIs are installed and can be dismissed", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.acpListHarnesses": UNAVAILABLE_HARNESSES,
      },
    },
  });
  await app.waitFor("id:agent-setup-banner");
  expect(app.shows("id:agent-setup-row-claude")).toBe(true);
  expect(app.shows("id:agent-setup-copy-codex")).toBe(true);

  await app.press("id:recheck-agent-harnesses-btn");
  await app.waitFor("No CLI found yet");

  await app.press("id:dismiss-agent-setup-banner");
  expect(app.shows("id:agent-setup-banner")).toBe(false);
});

test("Export Studio switches across Figma SVG, React, SwiftUI, and Tokens and writes files", async () => {
  const written: Array<{ path: string; content: string }> = [];

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.exportFrameCode": {
          format: "figma-svg",
          filename: "ios-home.svg",
          code: "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"393\" height=\"852\" />",
          language: "svg",
          warnings: [],
        },
        "DesignCore.exportTokensCode": {
          format: "figma-variables",
          filename: "figma-variables.json",
          code: "{\"collections\":[{\"name\":\"Lane Tokens\"}]}",
          language: "json",
          warnings: [],
        },
        "DesignCore.exportWriteText": (destPath: string, content: string) => {
          written.push({ path: destPath, content });
          return destPath;
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.press("id:transfer-toolbar");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:export-html-dialog");

  await app.press("id:export-format-figma-svg");
  await app.waitFor("id:export-code-preview");
  expect(app.shows("id:export-copy-code")).toBe(true);
  expect(app.value("id:export-html-path-input")).toContain(".svg");

  await app.press("id:export-format-react-tailwind");
  expect(app.value("id:export-html-path-input")).toContain(".tsx");

  await app.press("id:export-format-swiftui");
  expect(app.value("id:export-html-path-input")).toContain(".swift");

  await app.press("id:export-format-tokens");
  await app.press("id:export-token-format-figma-variables");
  expect(app.value("id:export-html-path-input")).toContain("figma-variables.json");

  await app.press("id:confirm-export-html");
  await app.waitUntil(() => written.length === 1);
  expect(written[0]?.path).toContain("figma-variables.json");
  expect(written[0]?.content).toContain("Lane Tokens");
});

test("Import Studio fetches Figma frames by URL and imports pasted SVG markup", async () => {
  const figmaImported: Array<{ url: string; nodeIds: string[]; syncTokens: boolean }> = [];
  const markupImported: Array<{ title: string; kind: string; content: string }> = [];

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.figmaPreviewUrl": () =>
          Promise.resolve({
            fileKey: "abc123",
            fileName: "Marketing Kit",
            requestedNodeId: "1:2",
            frames: [
              { nodeId: "1:2", name: "Hero", pageName: "Web", width: 1440, height: 900, kind: "FRAME" },
              { nodeId: "1:3", name: "Pricing", pageName: "Web", width: 1440, height: 900, kind: "FRAME" },
            ],
            warnings: [],
          }),
        "DesignCore.figmaImportUrl": (
          _slug: string,
          _pageId: string,
          url: string,
          _token: string | null,
          nodeIds: string[],
          syncTokens: boolean,
        ) => {
          figmaImported.push({ url, nodeIds, syncTokens });
          return Promise.resolve({
            frames: [{ id: "figma-hero", title: "Hero", file: "pages/figma-hero.html", width: 1440, height: 900 }],
            tokensUpdated: syncTokens,
            tokenCount: 4,
            warnings: [],
          });
        },
        "DesignCore.importMarkup": (_slug: string, _pageId: string, title: string, kind: string, content: string) => {
          markupImported.push({ title, kind, content });
          return {
            frames: [{ id: "pasted-card", title: title || "Pasted", file: "pages/pasted-card.html", width: 393, height: 852 }],
            tokensUpdated: false,
            tokenCount: 0,
            warnings: [],
          };
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.press("id:transfer-toolbar");
  await app.press("id:import-toolbar");
  await app.waitFor("id:import-dialog");

  await app.type("id:import-figma-url-input", "https://www.figma.com/design/abc123/Kit?node-id=1-2");
  await app.press("id:import-figma-fetch-btn");
  await app.waitFor("id:import-figma-frame-list");
  expect(app.shows("id:import-figma-frame-1:2")).toBe(true);
  expect(app.shows("id:import-figma-frame-1:3")).toBe(true);

  await app.press("id:confirm-import-btn");
  await app.waitUntil(() => figmaImported.length === 1);
  expect(figmaImported[0]?.nodeIds).toEqual(["1:2"]);
  expect(figmaImported[0]?.syncTokens).toBe(true);

  await app.press("id:transfer-toolbar");
  await app.press("id:import-toolbar");
  await app.waitFor("id:import-dialog");
  await app.press("id:import-tab-paste");
  await app.type("id:import-paste-input", "<svg width=\"320\" height=\"240\"><rect width=\"320\" height=\"240\" /></svg>");
  await app.press("id:confirm-import-btn");
  await app.waitUntil(() => markupImported.length === 1);
  expect(markupImported[0]?.content).toContain("<svg");
});

test("Export Studio links a local repo, pulls tokens, syncs frames, and opens HTML in browser", async () => {
  const openedPaths: string[] = [];
  const linkedPaths: Array<string | null> = [];
  const exportedRepos: Array<{ frameIds: string[]; format: string }> = [];

  const starterWithRepo = {
    slug: "starter-ios-app",
    projectDir: "/tmp/lane-test/projects/starter-ios-app",
    project: {
      ...CORE_MODULE_STUBS["DesignCore.listProjects"][0].project,
      linkedRepo: "/tmp/my-web-app",
    },
  };

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starterWithRepo],
        "DesignCore.openInBrowser": (path: string) => {
          openedPaths.push(path);
          return true;
        },
        "DesignCore.repoLink": (_slug: string, repoPath: string | null) => {
          linkedPaths.push(repoPath);
          return { ...starterWithRepo.project, linkedRepo: repoPath };
        },
        "DesignCore.repoExportFrames": (_slug: string, frameIds: string[], format: string) => {
          exportedRepos.push({ frameIds, format });
          return { writtenPaths: ["/tmp/my-web-app/src/components/IosHome.tsx"], tokensImported: 0, warnings: [] };
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.press("id:transfer-toolbar");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:repo-sync-bar");
  expect(app.shows("id:repo-pull-tokens-btn")).toBe(true);
  expect(app.shows("id:repo-export-btn")).toBe(true);
  expect(app.shows("id:export-open-browser")).toBe(true);

  await app.press("id:export-open-browser");
  await app.waitUntil(() => openedPaths.length === 1);
  expect(openedPaths[0]).toContain(".html");

  await app.press("id:transfer-toolbar");
  await app.press("id:export-html-toolbar");
  await app.waitFor("id:repo-sync-bar");
  await app.press("id:export-format-react-tailwind");
  await app.press("id:repo-export-btn");
  await app.waitUntil(() => exportedRepos.length === 1);
  expect(exportedRepos[0]?.format).toBe("react-tailwind");
  expect(exportedRepos[0]?.frameIds).toEqual(["ios-home"]);
  expect(linkedPaths.length).toBe(0);
});

test("Component Library lists saved components and inserts into the active frame", async () => {
  const inserted: Array<{ relFile: string; componentId: string }> = [];

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.componentsList": [
          { id: "primary-button", name: "Primary button", file: "_components/primary-button.html", bytes: 72 },
        ],
        "DesignCore.componentsInsert": (_slug: string, relFile: string, componentId: string) => {
          inserted.push({ relFile, componentId });
          return "rev-inserted-1";
        },
      },
    },
  });

  await app.press("Starter iOS App");
  await app.press("id:frame-header-ios-home");
  await app.waitFor("id:component-library-section");
  await app.waitFor("id:component-row-primary-button");
  await app.press("id:component-insert-primary-button");
  await app.waitUntil(() => inserted.length === 1);
  expect(inserted[0]).toEqual({ relFile: "pages/ios-home.html", componentId: "primary-button" });
});
