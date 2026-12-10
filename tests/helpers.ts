import type { CanvasReference, DesignProject, PersistedComment, RaceCandidateStatus } from "lane/core";
import { open } from "nsh/test";
import { SEMANTIC_COLOR_ROLES } from "../store";

export interface TestProjectEntry {
  slug: string;
  projectDir: string;
  project: DesignProject;
}

export const TEST_STARTER_PROJECT: TestProjectEntry = {
  slug: "starter-ios-app",
  projectDir: "/tmp/lane-test/projects/starter-ios-app",
  project: {
    name: "Starter iOS App",
    summary: "Test fixture project with iOS, web, and desktop frames.",
    updated: "2026-11-25T00:00:00Z",
    pages: [
      { id: "page-1", title: "Page 1" },
      { id: "system", title: "System" },
    ],
    frames: [
      {
        id: "ios-home",
        page: "page-1",
        title: "iOS home",
        file: "pages/ios-home.html",
        device: "ios",
        profile: "iphone-15",
        width: 393,
        height: 852,
        x: 0,
        y: 0,
        round: 1,
        flow: "checkout",
        order: 1,
        references: [],
        adopted: [],
        status: "draft",
        notes: "Hero typography and primary CTA above the safe-area bottom inset.",
      },
      {
        id: "web-page",
        page: "page-1",
        title: "Web page",
        file: "pages/web-page.html",
        device: "web",
        profile: "web",
        width: 1280,
        height: 832,
        x: 0,
        y: 952,
        round: 1,
        flow: "checkout",
        order: 2,
        references: [],
        adopted: [],
        status: "draft",
        notes: "Responsive web landing layout.",
      },
      {
        id: "desktop-app",
        page: "page-1",
        title: "Desktop app",
        file: "pages/desktop-app.html",
        device: "desktop",
        profile: "mac-window",
        width: 1440,
        height: 900,
        x: 1360,
        y: 952,
        round: 1,
        flow: "Desktop",
        order: 1,
        references: [],
        adopted: [],
        status: "draft",
        notes: "Three-column macOS workspace matching Native Shell AppKit chrome.",
      },
    ],
  },
};

export function cloneStarterProject(): TestProjectEntry {
  return {
    slug: TEST_STARTER_PROJECT.slug,
    projectDir: TEST_STARTER_PROJECT.projectDir,
    project: {
      ...TEST_STARTER_PROJECT.project,
      pages: TEST_STARTER_PROJECT.project.pages.map((p) => ({ ...p })),
      frames: TEST_STARTER_PROJECT.project.frames.map((f) => ({
        ...f,
        references: [...f.references],
        adopted: [...f.adopted],
      })),
    },
  };
}

export const TEST_STARTER_REFERENCE: CanvasReference = {
  id: "ref-starter-1",
  page: "page-1",
  title: "Checkout visual benchmark",
  src: "",
  app: "Linear",
  x: -332,
  y: 0,
  width: 280,
  height: 360,
  hidden: false,
  locked: false,
};

export const TEST_STARTER_COMMENT: PersistedComment = {
  id: "c-1",
  frameId: "ios-home",
  author: "Reviewer",
  body: "Verify top safe-area header spacing and contrast in dark mode.",
  resolved: false,
  createdAt: "2026-11-25T10:00:00Z",
  x: 0.5,
  y: 0.14,
  replies: [],
};

const STUB_STUDIO_SNAPSHOT = {
  slug: "starter-ios-app",
  tokensPath: "/tmp/lane-test/projects/starter-ios-app/_system/tokens.json",
  exists: true,
  primaryContrastLight: 18.7,
  secondaryContrastLight: 5.3,
  primaryContrastDark: 19.6,
  secondaryContrastDark: 9.8,
  roles: SEMANTIC_COLOR_ROLES.map((r) => ({
    key: r.token.replace(/^--color-/, "").replace(/^--/, ""),
    cssVar: r.token,
    group: r.group,
    label: r.label,
    lightHex: r.lightHex,
    darkHex: r.darkHex,
    lightOklch: "oklch(0.550 0.010 250.0)",
    darkOklch: "oklch(0.250 0.010 250.0)",
  })),
};

export const STUB_RACE_SESSION = {
  raceId: "race-1",
  slug: "starter-ios-app",
  prompt: "Explore two visual directions for the primary flow",
  createdMs: 1732500000000,
  status: "active",
  winnerCandidateId: null,
  blindMode: false,
  blindRevealed: false,
  candidates: [
    {
      candidateId: "cand-1-opencode",
      harness: "opencode",
      label: "OpenCode",
      workspaceDir:
        "/tmp/lane-test/projects/starter-ios-app/_races/race-1/cand-1-opencode",
      status: "ready" as RaceCandidateStatus,
      auditErrors: 0,
      auditWarnings: 0,
      auditDiagnostics: [],
      summary: "Isolated candidate ready · 0E / 0W",
      revision: 0,
      toolCalls: 0,
    },
    {
      candidateId: "cand-2-claude",
      harness: "claude",
      label: "Claude Code",
      workspaceDir:
        "/tmp/lane-test/projects/starter-ios-app/_races/race-1/cand-2-claude",
      status: "ready" as RaceCandidateStatus,
      auditErrors: 0,
      auditWarnings: 1,
      auditDiagnostics: [],
      summary: "Isolated candidate ready · 0E / 1W",
      revision: 0,
      toolCalls: 0,
    },
  ],
};

const STUB_RACE_PROMOTED = {
  ...STUB_RACE_SESSION,
  status: "promoted",
  winnerCandidateId: "cand-1-opencode",
  candidates: [
    {
      ...STUB_RACE_SESSION.candidates[0],
      status: "promoted",
      summary: "Promoted to project workspace",
    },
    {
      ...STUB_RACE_SESSION.candidates[1],
      status: "completed",
    },
  ],
};

const STUB_RACE_COMPLETED = {
  ...STUB_RACE_SESSION,
  status: "completed",
  candidates: STUB_RACE_SESSION.candidates.map((candidate) => ({
    ...candidate,
    status: "completed",
  })),
};

type StubValue = null | boolean | number | string | StubValue[] | { [key: string]: StubValue };

export const STUB_TURN_EVENTS = [
  {
    seq: 1,
    turnId: "turn-1",
    kind: "text",
    message: "Hello! How ",
    toolName: null,
    permissionId: null,
    tsMs: 1732500000000,
  },
  {
    seq: 2,
    turnId: "turn-1",
    kind: "text",
    message: "can I help you today?",
    toolName: null,
    permissionId: null,
    tsMs: 1732500000100,
  },
  {
    seq: 3,
    turnId: "turn-1",
    kind: "tool",
    message: "wrote tokens.css (done)",
    toolName: "wrote tokens.css",
    permissionId: null,
    tsMs: 1732500000200,
  },
];

export const CORE_MODULE_STUBS = {
  "DesignCore.resolveDesignRoot": "/tmp/lane-test/projects",
  "DesignCore.startFrameServer": "http://127.0.0.1:49999",
  "DesignCore.frameServerOrigin": "http://127.0.0.1:49999",
  "DesignCore.shutdown": null,
  "DesignCore.acpResetChatSession": null,
  "DesignCore.snapshotIndex": "",
  "DesignCore.snapshotWaitReady": false,
  "DesignCore.setCapturePaused": null,
  "DesignCore.canvasInvalidateKey": null,
  "DesignCore.listProjects": [
    {
      slug: TEST_STARTER_PROJECT.slug,
      projectDir: TEST_STARTER_PROJECT.projectDir,
      project: {
        name: TEST_STARTER_PROJECT.project.name,
        summary: TEST_STARTER_PROJECT.project.summary ?? "",
        updated: TEST_STARTER_PROJECT.project.updated ?? "",
        pages: TEST_STARTER_PROJECT.project.pages.map((p) => ({ id: p.id, title: p.title })),
        frames: TEST_STARTER_PROJECT.project.frames.map((f) => ({
          id: f.id,
          page: f.page,
          title: f.title,
          file: f.file,
          device: f.device,
          profile: f.profile,
          width: f.width,
          height: f.height,
          x: f.x,
          y: f.y,
          round: f.round,
          flow: f.flow ?? "",
          order: f.order ?? 1,
          references: [...f.references],
          adopted: [...f.adopted],
          status: f.status,
          notes: f.notes ?? "",
        })),
      },
    },
  ],
  "DesignCore.writeLockState": "idle",
  "DesignCore.acquireWriteLock": "userEditing",
  "DesignCore.releaseWriteLock": null,
  "DesignCore.saveManifest": null,
  "DesignCore.saveManifestCoalesced": null,
  "DesignCore.restoreProject": {
    name: TEST_STARTER_PROJECT.project.name,
    summary: TEST_STARTER_PROJECT.project.summary ?? "",
    updated: TEST_STARTER_PROJECT.project.updated ?? "",
    pages: TEST_STARTER_PROJECT.project.pages.map((p) => ({ id: p.id, title: p.title })),
    frames: TEST_STARTER_PROJECT.project.frames.map((f) => ({
      id: f.id,
      page: f.page,
      title: f.title,
      file: f.file,
      device: f.device,
      profile: f.profile,
      width: f.width,
      height: f.height,
      x: f.x,
      y: f.y,
      round: f.round,
      flow: f.flow ?? "",
      order: f.order ?? 1,
      references: [...f.references],
      adopted: [...f.adopted],
      status: f.status,
      notes: f.notes ?? "",
    })),
  },
  "DesignCore.saveManifestWithFrames": null,
  "DesignCore.deleteFrameElement": null,
  "DesignCore.canUndo": true,
  "DesignCore.canRedo": false,
  "DesignCore.configFilePaths": { settings: "/tmp/lane-test/config/settings.json", secrets: "/tmp/lane-test/config/secrets.json" },
  "DesignCore.resolveAssetRoot": "/tmp/lane-test/assets",
  "DesignCore.resolveCacheRoot": "/tmp/lane-test/cache",
  "DesignCore.mcpTestServer": [{ name: "reference_search", description: "Search design references" }],
  "DesignCore.acpListHarnesses": [
    { id: "opencode", label: "OpenCode", command: "opencode acp", available: true, custom: false, resolvedPath: "/opt/homebrew/bin/opencode" },
    { id: "claude", label: "Claude Code", command: "claude-agent-acp", available: true, custom: false, resolvedPath: "/usr/local/bin/claude-agent-acp" },
    { id: "codex", label: "Codex", command: "codex-acp", available: false, custom: false, resolvedPath: null },
    { id: "pi", label: "Pi", command: "pi-acp", available: false, custom: false, resolvedPath: null },
    { id: "antigravity", label: "Antigravity", command: "agy acp", available: false, custom: false, resolvedPath: null },
  ],
  "DesignCore.acpStartTurn": {
    turnId: "turn-1",
    slug: "starter-ios-app",
    harness: "opencode",
    status: "running",
  },
  "DesignCore.acpReadCatalogCache": [],
  "DesignCore.acpProbeHarness": {
    harness: "opencode",
    harnessLabel: "OpenCode",
    live: true,
    models: [
      { value: "opencode/big-pickle", name: "Big Pickle" },
      { value: "opencode/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    ],
    efforts: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    currentModel: "opencode/big-pickle",
    currentEffort: "high",
  },
  "DesignCore.acpNextBatch": { status: "completed", events: STUB_TURN_EVENTS },
  "DesignCore.acpRespondPermission": null,
  "DesignCore.acpCancelTurn": null,
  "DesignCore.commandKeyHeld": false,
  "DesignCore.shiftKeyHeld": false,
  "DesignCore.studioReadTokens": STUB_STUDIO_SNAPSHOT,
  "DesignCore.studioApplyToken": STUB_STUDIO_SNAPSHOT,
  "DesignCore.studioDerivePalette": STUB_STUDIO_SNAPSHOT,
  "DesignCore.kitsList": [
    {
      id: "ios-27-glass",
      name: "iOS 27 Liquid Glass",
      platform: "ios",
      version: "1.0.0",
      description:
        "Translucent Liquid Glass bars, pills, grouped lists, sheets, and safe-area helpers.",
      componentCount: 8,
      installed: false,
    },
  ],
  "DesignCore.kitsInstall": {
    kitId: "ios-27-glass",
    systemCssPath: "/tmp/lane-test/projects/starter-ios-app/_system/system.css",
    updated: false,
    message: "Installed iOS 27 Liquid Glass into _system/system.css",
  },
  "DesignCore.systemBoardStatus": {
    slug: "starter-ios-app",
    hasSystemCss: false,
    hasTokensCss: true,
    hasGuidelines: false,
    installedKits: [],
    summary: "Shared system active · 0 kits installed",
  },
  "DesignCore.loadFrameHtml": "<!doctype html><html><body><div class=\"cloned\">Cloned Frame</div></body></html>",
  "DesignCore.pickOpenFiles": [],
  "DesignCore.prepareCanvasFileDrops": true,
  "DesignCore.auditCanvasDragTargets": "{\"viewportFound\":true,\"rootHasFileDrop\":true,\"hijackingViews\":[]}",
  "DesignCore.exportHtml": { path: "/tmp/starter-ios-app-ios-home.html", warnings: [] },
  "DesignCore.exportFramePng": "/tmp/starter-ios-app-ios-home.png",
  "DesignCore.setFigmaToken": true,
  "DesignCore.figmaPreviewUrl": {
    fileKey: "mockFileKey",
    fileName: "Mock Figma File",
    requestedNodeId: null,
    frames: [
      { nodeId: "1:2", name: "Home", pageName: "Page 1", width: 393, height: 852, kind: "FRAME" },
    ],
    warnings: [],
  },
  "DesignCore.figmaImportUrl": {
    frames: [{ id: "figma-home", title: "Home", file: "pages/figma-home.html", width: 393, height: 852 }],
    tokensUpdated: false,
    tokenCount: 0,
    warnings: [],
  },
  "DesignCore.figmaPreviewJson": {
    fileKey: "local-json",
    fileName: "Figma JSON",
    requestedNodeId: null,
    frames: [
      { nodeId: "1:2", name: "Home", pageName: "Page 1", width: 393, height: 852, kind: "FRAME" },
    ],
    warnings: [],
  },
  "DesignCore.figmaImportJson": {
    frames: [{ id: "figma-home", title: "Home", file: "pages/figma-home.html", width: 393, height: 852 }],
    tokensUpdated: false,
    tokenCount: 0,
    warnings: [],
  },
  "DesignCore.importFiles": {
    frames: [{ id: "imported-screen", title: "Imported Screen", file: "pages/imported-screen.html", width: 1280, height: 832 }],
    tokensUpdated: false,
    tokenCount: 0,
    warnings: [],
  },
  "DesignCore.importMarkup": {
    frames: [{ id: "imported-svg", title: "Imported SVG", file: "pages/imported-svg.html", width: 393, height: 852 }],
    tokensUpdated: false,
    tokenCount: 0,
    warnings: [],
  },
  "DesignCore.exportFrameCode": {
    format: "react-tailwind",
    filename: "Home.tsx",
    code: "export function Home() {\n  return <div />;\n}\n",
    language: "tsx",
    warnings: [],
  },
  "DesignCore.exportTokensCode": {
    format: "css",
    filename: "tokens.css",
    code: ":root {\n  --color-bg: #FFFFFF;\n}\n",
    language: "css",
    warnings: [],
  },
  "DesignCore.exportWriteText": "/tmp/Home.tsx",
  "DesignCore.exportFramesBatch": { paths: ["/tmp/Home.tsx"], warnings: [] },
  "DesignCore.pickDirectory": "/tmp/mock-repo",
  "DesignCore.openInBrowser": true,
  "DesignCore.repoInspect": {
    repoPath: "/tmp/mock-repo",
    framework: "next-react",
    styling: "tailwind-v4",
    componentsDir: "src/components",
    tokensFile: "src/app/globals.css",
    tokenCandidates: ["src/app/globals.css"],
    isGit: true,
    branch: "main",
  },
  "DesignCore.repoLink": {
    name: TEST_STARTER_PROJECT.project.name,
    summary: TEST_STARTER_PROJECT.project.summary ?? "",
    updated: TEST_STARTER_PROJECT.project.updated ?? "",
    pages: TEST_STARTER_PROJECT.project.pages.map((p) => ({ id: p.id, title: p.title })),
    frames: [],
    linkedRepo: "/tmp/mock-repo",
  },
  "DesignCore.repoPullTokens": {
    frames: [],
    tokensUpdated: true,
    tokenCount: 6,
    warnings: [],
  },
  "DesignCore.repoExportFrames": {
    writtenPaths: ["/tmp/mock-repo/src/components/IosHome.tsx"],
    tokensImported: 0,
    warnings: [],
  },
  "DesignCore.componentsList": [],
  "DesignCore.componentsSaveFromFrame": {
    id: "primary-button",
    name: "Primary button",
    file: "_components/primary-button.html",
    bytes: 64,
  },
  "DesignCore.componentsInsert": "rev-comp-1",
  "DesignCore.componentsDelete": true,
  "DesignCore.getSettings": {
    projectsRoot: "",
    cacheRoot: "",
    assetsRoot: "",
    defaultHarness: "opencode",
    defaultModel: "",
    defaultReasoningEffort: "default",
    lastChatHarness: "",
    lastChatModel: "",
    lastChatReasoningEffort: "",
    lastModelsByHarness: {},
    followUpMode: "steer",
    autoApprove: true,
    autoCompact: true,
    favoriteModels: [],
    disabledHarnesses: [],
    customHarnesses: [],
    mcpServers: [],
    aiAssetProvider: "none",
    xaiApiKey: "",
    xaiModel: "",
    falApiKey: "",
    falModel: "",
    geminiApiKey: "",
    geminiModel: "",
    autoCheckUpdates: true,
    autoInstallUpdates: false,
    updateChannel: "stable",
    skippedUpdateVersion: "",
    figmaToken: "",
  },
  "DesignCore.saveSettings": {
    projectsRoot: "",
    cacheRoot: "",
    assetsRoot: "",
    defaultHarness: "claude",
    defaultModel: "claude-sonnet-4",
    defaultReasoningEffort: "high",
    lastChatHarness: "",
    lastChatModel: "",
    lastChatReasoningEffort: "",
    lastModelsByHarness: {},
    followUpMode: "steer",
    autoApprove: true,
    autoCompact: true,
    favoriteModels: [],
    disabledHarnesses: [],
    customHarnesses: [],
    mcpServers: [],
    aiAssetProvider: "none",
    xaiApiKey: "",
    xaiModel: "",
    falApiKey: "",
    falModel: "",
    geminiApiKey: "",
    geminiModel: "",
    autoCheckUpdates: true,
    autoInstallUpdates: false,
    updateChannel: "stable",
    skippedUpdateVersion: "",
    figmaToken: "",
  },
  "DesignCore.raceList": [],
  "DesignCore.raceStart": STUB_RACE_SESSION,
  "DesignCore.raceStartSlots": STUB_RACE_SESSION,
  "DesignCore.raceRunCandidates": {
    ...STUB_RACE_SESSION,
    status: "running",
  },
  "DesignCore.racePromoteWinner": STUB_RACE_PROMOTED,
  "DesignCore.raceSetBlindMode": null,
  "DesignCore.raceExportCard": "/tmp/lane-test/projects/starter-ios-app/_races/race-1/race-card-light.png",
  "DesignCore.cursorInView": null,
  "DesignCore.vectorStageSync": null,
  "DesignCore.vectorStageSetCamera": null,
  "DesignCore.vectorStageEval": null,
  "DesignCore.vectorStageDestroy": null,
  "DesignCore.snapshotListTiled": "[]",
  "DesignCore.raceMove": STUB_RACE_SESSION,
  "DesignCore.raceDiscard": true,
  "DesignCore.createProjectOnDisk": null,
  "DesignCore.duplicateProjectOnDisk": null,
  "DesignCore.projectRevision": "rev-1",
  "DesignCore.saveFrameHtml": null,
  "DesignCore.commentsList": [],
  "DesignCore.commentsAdd": null,
  "DesignCore.commentsAddPinned": null,
  "DesignCore.commentsToggleResolved": null,
  "DesignCore.commentsDelete": null,
  "DesignCore.commentsEdit": null,
  "DesignCore.commentsAddReply": null,
  "DesignCore.commentsEditReply": null,
  "DesignCore.commentsDeleteReply": null,
  "DesignCore.restartFrameServer": "http://127.0.0.1:43299",
  "DesignCore.loadChatHistory": null,
  "DesignCore.saveChatHistory": null,
  "DesignCore.referencesList": [],
  "DesignCore.referencesSave": [],
  "DesignCore.referencesImportFile": [],
  "DesignCore.referencesImportImage": [],
} satisfies Record<string, StubValue>;

export const DESKTOP_OPTS = {
  width: 1440,
  height: 900,
  platform: "macos" as const,
  modules: {
    "lane/core": CORE_MODULE_STUBS,
  },
};

export async function openCompletedRace() {
  const starter = cloneStarterProject();
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    // Headless selectors use the unscaled canvas bounds. Leave room for both candidates.
    width: 5100,
    modules: {
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.listProjects": [starter],
        "DesignCore.canUndo": true,
        "DesignCore.restoreProject": starter.project,
        "DesignCore.raceList": [STUB_RACE_COMPLETED],
        "DesignCore.racePromoteWinner": (slug: string, raceId: string, candidateId: string) => {
          if (slug !== STUB_RACE_COMPLETED.slug || raceId !== STUB_RACE_COMPLETED.raceId ||
              !STUB_RACE_COMPLETED.candidates.some((candidate) => candidate.candidateId === candidateId)) {
            throw new Error(`Unexpected race promotion: ${slug}/${raceId}/${candidateId}`);
          }
          return {
            ...STUB_RACE_COMPLETED,
            status: "promoted",
            winnerCandidateId: candidateId,
            candidates: STUB_RACE_COMPLETED.candidates.map((candidate) =>
              candidate.candidateId === candidateId
                ? { ...candidate, status: "promoted", summary: "Promoted to project workspace" }
                : candidate,
            ),
          };
        },
      },
    },
  });
  await app.press("Starter iOS App");
  await app.waitFor("id:frame-header-ios-home");
  return app;
}

export const OPEN_CODE_RACE_FRAME = "id:canvas-race-frame-cand-1-opencode";
export const CLAUDE_RACE_FRAME = "id:canvas-race-frame-cand-2-claude";
export const OPEN_CODE_RACE_HEADER = "id:canvas-race-header-cand-1-opencode";
export const CLAUDE_RACE_HEADER = "id:canvas-race-header-cand-2-claude";
