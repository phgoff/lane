import { expect, open, test } from "nsh/test";
import type { LaneSettings } from "../bridge/core";
import { buildApplicationMenuItems } from "../desktop/menu";
import {
  armInstallOnQuit,
  cancelUpdateDownload,
  checkForAppUpdates,
  downloadAppUpdate,
  formatReleaseNotesPreview,
  formatUpdateBytes,
  formatUpdateError,
  isUpdaterSupported,
  releaseNotesPageUrl,
  resetUpdaterStateForTests,
  restartToApplyUpdate,
  setAutoCheckUpdates,
  setAutoInstallUpdates,
  setUpdateChannel,
  setUpdaterAdapterForTests,
  skipUpdateVersion,
  updateProgressPercent,
  updateState,
} from "../store/updater";
import { CORE_MODULE_STUBS, DESKTOP_OPTS } from "./helpers";

function readChannelArg(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const ch: unknown = Reflect.get(data, "channel");
  return typeof ch === "string" ? ch : undefined;
}

function makeTestSettings(overrides: Partial<LaneSettings> = {}): LaneSettings {
  return {
    projectsRoot: "",
    assetsRoot: "",
    cacheRoot: "",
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
    ...overrides,
  };
}

const PACKAGED_APP_INFO = {
  id: "dev.lane.app",
  name: "Lane",
  version: "0.1.0",
  build: 1,
  development: false,
};

const PACKAGED_SHELL_INFO = {
  version: "0.1.0",
  build: 1,
  nshVersion: "0.9.0",
  packages: false,
};

test("TitleBar update pill and Settings Updates flow through available, ready, install-on-quit, and restart", async () => {
  let downloadCalled = false;
  let shutdownCalled = false;
  let installOnQuitCalled = false;
  let installAndRestartCalled = false;

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      nsh: {
        appInfo: PACKAGED_APP_INFO,
      },
      "nsh/updater": {
        shellInfo: PACKAGED_SHELL_INFO,
        checkForUpdate: () => ({
          version: "1.2.0",
          notes: [
            "## What's new",
            "",
            "- **Faster canvas.** Pan and zoom large projects more smoothly.",
            "- **Inline text editing.** Double-click text in a frame to start typing.",
          ].join("\n"),
          url: "https://github.com/phgoff/lane/releases/tag/v1.2.0",
          canInstall: true,
          shell: false,
        }),
        downloadUpdate: () => {
          downloadCalled = true;
          return null;
        },
        installOnQuit: () => {
          installOnQuitCalled = true;
          return null;
        },
        installAndRestart: () => {
          installAndRestartCalled = true;
          return null;
        },
      },
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.shutdown": () => {
          shutdownCalled = true;
          return null;
        },
      },
    },
  });

  expect(app.shows("id:titlebar-update-pill")).toBe(false);
  await app.clock?.runFor(4100);
  await app.waitFor("id:titlebar-update-pill >> text:Update v1.2.0");

  // Clicking the TitleBar pill opens the Update popover with release notes and actions.
  await app.press("id:titlebar-update-pill");
  await app.waitFor("id:updates-notes-popover");
  expect(app.shows("text:Update ready to download")).toBe(true);
  expect(app.texts().some((text) => text.includes("Pan and zoom large projects more smoothly."))).toBe(true);
  expect(app.texts().some((text) => text.includes("Double-click text in a frame to start typing."))).toBe(true);
  expect(app.shows("text:View full release notes")).toBe(true);
  expect(app.shows("id:updates-popover-download-btn")).toBe(true);
  await app.press("id:updates-popover-settings-btn");
  await app.waitFor("id:settings-updates-tab");
  expect(app.shows("text:Lane v1.2.0 is available")).toBe(true);
  // Release notes stay out of the inline card to prevent layout shifting until opened.
  expect(app.shows("id:updates-release-notes-btn")).toBe(true);
  expect(app.shows("id:updates-notes-popover")).toBe(false);
  expect(app.shows("id:updates-download-btn")).toBe(true);

  // Download completes -> transitions to ready state in Settings & TitleBar pill.
  await app.press("id:updates-download-btn");
  await app.waitUntil(() => downloadCalled);
  await app.waitFor("text:Lane v1.2.0 is ready to install");
  expect(app.shows("id:updates-restart-btn")).toBe(true);
  expect(app.shows("id:updates-install-on-quit-btn")).toBe(true);

  // Closing Settings reveals the primary Restart to update TitleBar pill and its popover.
  await app.press("role:button[Close settings]");
  await app.waitFor("id:titlebar-update-pill >> text:Restart to update");
  await app.press("id:titlebar-update-pill");
  await app.waitFor("id:updates-notes-popover");
  expect(app.shows("text:Update ready to install")).toBe(true);
  expect(app.shows("id:updates-popover-restart-btn")).toBe(true);
  expect(app.shows("id:updates-popover-install-on-quit-btn")).toBe(true);
  await app.keyboard.press("Escape");
  await app.waitFor("id:updates-notes-popover", { state: "gone" });

  // Reopen Settings -> Updates and verify Install on Quit and Restart to Update.
  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-updates");
  await app.press("id:updates-install-on-quit-btn");
  await app.waitUntil(() => installOnQuitCalled);
  await app.waitFor("text:Installs when you quit Lane.");
  expect(app.enabled("id:updates-install-on-quit-btn")).toBe(false);

  await app.press("id:updates-restart-btn");
  await app.waitUntil(() => shutdownCalled && installAndRestartCalled);
});

test("canInstall: false routes to Download manually and opens the release URL", async () => {
  const releaseUrl = "https://github.com/phgoff/lane/releases/tag/v1.3.0";
  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      ...DESKTOP_OPTS.modules,
      nsh: {
        appInfo: PACKAGED_APP_INFO,
      },
      "nsh/updater": {
        shellInfo: PACKAGED_SHELL_INFO,
        checkForUpdate: () => ({
          version: "1.3.0",
          notes: "Manual installer package required on this system.",
          url: releaseUrl,
          canInstall: false,
          shell: false,
        }),
      },
    },
  });

  await app.clock?.runFor(4100);
  await app.waitFor("id:titlebar-update-pill >> text:Update v1.3.0");
  await app.press("id:titlebar-update-pill");
  await app.waitFor("id:updates-popover-download-manual-btn");
  expect(app.shows("id:updates-popover-download-btn")).toBe(false);
  await app.press("id:updates-popover-settings-btn");
  await app.waitFor("id:updates-download-manual-btn");
  expect(app.shows("id:updates-download-btn")).toBe(false);

  await app.press("id:updates-download-manual-btn");
  await app.waitUntil(() => app.openedUrls().includes(releaseUrl));
});

test("cancelling an active update download streams progress and returns cleanly to available state", async () => {
  let aborted = false;
  const sampleUpdate = {
    version: "1.2.1",
    notes: "Patch release.",
    url: "https://github.com/phgoff/lane/releases/tag/v1.2.1",
    canInstall: true,
    shell: false,
  };

  try {
    setUpdaterAdapterForTests({
      appInfo: () => PACKAGED_APP_INFO,
      shellInfo: () => PACKAGED_SHELL_INFO,
      getSettings: () => makeTestSettings(),
      checkForUpdate: async () => sampleUpdate,
      downloadUpdate: (onProgress, opts) =>
        new Promise<void>((_resolve, reject) => {
          onProgress?.({ received: 42 * 1024 * 1024, total: 100 * 1024 * 1024 });
          opts?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        }),
    });

    resetUpdaterStateForTests();
    await checkForAppUpdates({ quiet: false });
    expect(updateState()).toMatchObject({ kind: "available", update: sampleUpdate });

    const pending = downloadAppUpdate();
    expect(updateState()).toMatchObject({
      kind: "downloading",
      received: 42 * 1024 * 1024,
      total: 100 * 1024 * 1024,
    });
    const current = updateState();
    expect(
      current.kind === "downloading" ? updateProgressPercent(current.received, current.total) : null,
    ).toBe(42);

    cancelUpdateDownload();
    await pending;
    expect(aborted).toBe(true);
    expect(updateState()).toMatchObject({ kind: "available", update: sampleUpdate });
  } finally {
    setUpdaterAdapterForTests(null);
    resetUpdaterStateForTests();
  }
});

test("switching Stable <-> Nightly channel persists updateChannel and checks the selected channel", async () => {
  const savedChannels: string[] = [];
  const checkedChannels: Array<string | undefined> = [];

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      nsh: {
        appInfo: PACKAGED_APP_INFO,
      },
      "nsh/updater": {
        shellInfo: PACKAGED_SHELL_INFO,
        checkForUpdate: (data: unknown) => {
          const channel = readChannelArg(data);
          checkedChannels.push(channel);
          if (channel === "nightly") {
            return {
              version: "1.3.0-nightly.1",
              notes: "Rolling nightly build.",
              url: "https://github.com/phgoff/lane/releases/tag/nightly",
              canInstall: true,
              shell: false,
            };
          }
          return {
            version: "1.2.0",
            notes: "Stable release.",
            url: "https://github.com/phgoff/lane/releases/tag/v1.2.0",
            canInstall: true,
            shell: false,
          };
        },
      },
      "lane/core": {
        ...CORE_MODULE_STUBS,
        "DesignCore.saveSettings": (settings: unknown) => {
          if (typeof settings === "object" && settings !== null) {
            const ch: unknown = Reflect.get(settings, "updateChannel");
            if (typeof ch === "string") savedChannels.push(ch);
          }
          return settings;
        },
      },
    },
  });

  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-updates");
  await app.waitFor("id:updates-check-btn");
  await app.press("id:updates-check-btn");
  await app.waitFor("text:Lane v1.2.0 is available");
  expect(checkedChannels).toEqual([undefined]);

  await app.press("id:updates-channel-nightly");
  await app.waitUntil(() => savedChannels.includes("nightly"));
  await app.waitFor("id:updates-check-btn");

  await app.press("id:updates-check-btn");
  await app.waitFor("text:Lane v1.3.0-nightly.1 is available");
  expect(checkedChannels).toEqual([undefined, "nightly"]);
});

test("Windows renders Ctrl+ shortcuts, Command Palette includes Check for Updates, and menus adapt per OS", async () => {
  const macMenus = buildApplicationMenuItems(true);
  const macTopLabels = macMenus.map((item) => ("label" in item ? item.label : ""));
  expect(macTopLabels).toEqual(["Lane", "File", "Edit", "Studio"]);

  const winMenus = buildApplicationMenuItems(false);
  const winTopLabels = winMenus.map((item) => ("label" in item ? item.label : ""));
  expect(winTopLabels).toEqual(["File", "Edit", "Studio", "Help"]);

  const helpMenu = winMenus[3];
  const helpSubmenu = helpMenu && "submenu" in helpMenu ? (helpMenu.submenu ?? []) : [];
  const helpLabels = helpSubmenu
    .map((entry) => (entry && typeof entry === "object" && "label" in entry ? entry.label : ""))
    .filter(Boolean);
  expect(helpLabels).toContain("Check for Updates…");
  expect(helpLabels).toContain("About Lane");

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    platform: "windows",
  });

  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("text:Ctrl+K");
  expect(app.texts()).toContain("Ctrl+,");
  expect(app.texts()).not.toContain("⌘K");
  await app.press("role:button[Close settings]");

  await app.press("Starter iOS App");
  await app.waitFor("iOS home");
  await app.keyboard.press("mod+k");
  await app.waitFor("Command palette");
  await app.waitFor("text:Check for updates");
  await app.press("text:Check for updates");
  await app.waitFor("id:settings-updates-tab");
  expect(app.shows("id:updates-auto-install-toggle")).toBe(true);
  expect(app.texts().some((text) => text.includes("NSH runtime"))).toBe(false);
  expect(app.texts()).not.toContain("Windows");
});

test("store/updater enforces dev/local-nightly guards, quiet skip/error rules, and shutdown-before-restart order", async () => {
  const saved: LaneSettings[] = [];
  const callOrder: string[] = [];
  let currentSettings = makeTestSettings();

  try {
    // Development build is never eligible for in-app updates.
    setUpdaterAdapterForTests({
      appInfo: () => ({ id: "dev.lane.app", name: "Lane", version: "0.1.0", build: 1, development: true }),
      shellInfo: () => ({ version: "0.1.0", build: 1, nshVersion: "0.9.0", packages: false }),
    });
    expect(isUpdaterSupported()).toBe(false);

    // Local Nightly sandbox (dev.lane.app.nightly) is protected from overwriting with prod.
    setUpdaterAdapterForTests({
      appInfo: () => ({ id: "dev.lane.app.nightly", name: "Lane Nightly", version: "0.1.0", build: 1, development: false }),
      shellInfo: () => ({ version: "0.1.0", build: 1, nshVersion: "0.9.0", packages: false }),
    });
    expect(isUpdaterSupported()).toBe(false);

    // Null shell version (unpackaged run) is unsupported.
    setUpdaterAdapterForTests({
      appInfo: () => ({ id: "dev.lane.app", name: "Lane", version: "0.1.0", build: 1, development: false }),
      shellInfo: () => ({ version: null, build: null, nshVersion: "0.9.0", packages: false }),
    });
    expect(isUpdaterSupported()).toBe(false);

    // Production packaged build supports updates, quiet check swallows offline error, manual check surfaces it.
    let failCheck = true;
    const sampleUpdate = {
      version: "0.2.0",
      notes: "Release notes",
      url: "https://github.com/phgoff/lane/releases/tag/v0.2.0",
      canInstall: true,
      shell: false,
    };

    setUpdaterAdapterForTests({
      appInfo: () => ({ id: "dev.lane.app", name: "Lane", version: "0.1.0", build: 1, development: false }),
      shellInfo: () => ({ version: "0.1.0", build: 1, nshVersion: "0.9.0", packages: false }),
      getSettings: () => currentSettings,
      saveSettings: async (next) => {
        currentSettings = next;
        saved.push(next);
        return next;
      },
      checkForUpdate: async () => {
        if (failCheck) throw new Error("Offline");
        return sampleUpdate;
      },
      downloadUpdate: async (onProgress, opts) => {
        onProgress?.({ received: 50, total: 100 });
        if (opts?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
      },
      shutdownCore: () => {
        callOrder.push("shutdownCore");
      },
      installAndRestart: async () => {
        callOrder.push("installAndRestart");
      },
      installOnQuit: async () => {
        callOrder.push("installOnQuit");
      },
    });

    expect(isUpdaterSupported()).toBe(true);
    expect(updateProgressPercent(42, 100)).toBe(42);
    expect(updateProgressPercent(42, null)).toBe(null);
    expect(formatUpdateBytes(10 * 1024 * 1024)).toBe("10.0 MB");

    resetUpdaterStateForTests();
    await checkForAppUpdates({ quiet: true });
    expect(updateState().kind).toBe("idle");

    await checkForAppUpdates({ quiet: false });
    expect(updateState()).toMatchObject({ kind: "error", message: "Offline", channel: "stable" });

    // Skipped version is suppressed on quiet check, shown on manual check.
    failCheck = false;
    await skipUpdateVersion("0.2.0");
    expect(currentSettings.skippedUpdateVersion).toBe("0.2.0");
    await checkForAppUpdates({ quiet: true });
    expect(updateState().kind).toBe("idle");

    await checkForAppUpdates({ quiet: false });
    expect(updateState()).toMatchObject({ kind: "available", update: sampleUpdate });

    // Download -> ready -> armInstallOnQuit -> restartToApplyUpdate runs shutdownCore BEFORE installAndRestart.
    await downloadAppUpdate();
    expect(updateState()).toMatchObject({ kind: "ready", installOnQuitArmed: false });
    await armInstallOnQuit();
    expect(updateState()).toMatchObject({ kind: "ready", installOnQuitArmed: true });
    await restartToApplyUpdate();
    expect(callOrder).toEqual(["installOnQuit", "shutdownCore", "installAndRestart"]);

    // Channel & auto-check persistence.
    await setUpdateChannel("nightly");
    await setAutoCheckUpdates(false);
    expect(currentSettings.updateChannel).toBe("nightly");
    expect(currentSettings.autoCheckUpdates).toBe(false);
    expect(saved.length).toBeGreaterThanOrEqual(3);
    cancelUpdateDownload();
  } finally {
    resetUpdaterStateForTests();
    setUpdaterAdapterForTests(null);
  }
});

test("Settings Updates shows v0.1.0 and friendly copy instead of raw release URLs on HTTP 404", async () => {
  expect(
    formatUpdateError(
      new Error("https://github.com/phgoff/lane/releases/latest/download/latest.json: HTTP 404"),
      "stable",
    ),
  ).toEqual({
    title: "No updates published yet",
    message: "No Stable release has been published yet.",
    noRelease: true,
  });
  expect(
    formatUpdateError(
      new Error("https://github.com/phgoff/lane/releases/download/nightly/latest.json: HTTP 404"),
      "nightly",
    ),
  ).toEqual({
    title: "No updates published yet",
    message: "No Nightly release has been published yet.",
    noRelease: true,
  });
  expect(formatUpdateError(new Error("dns lookup failed"), "stable")).toEqual({
    title: "Couldn't reach update server",
    message: "Check your internet connection and try again.",
    noRelease: false,
  });
  expect(
    formatUpdateError(new Error("https://github.com/phgoff/lane/releases/latest.json: HTTP 500"), "stable"),
  ).toEqual({
    title: "Update check failed",
    message: "HTTP 500",
    noRelease: false,
  });

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      ...DESKTOP_OPTS.modules,
      nsh: {
        appInfo: PACKAGED_APP_INFO,
      },
      "nsh/updater": {
        shellInfo: PACKAGED_SHELL_INFO,
        checkForUpdate: () => {
          throw new Error("https://github.com/phgoff/lane/releases/latest/download/latest.json: HTTP 404");
        },
      },
    },
  });

  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-updates");
  await app.waitFor("text:Lane v0.1.0");
  expect(app.texts().some((text) => text.includes("(build "))).toBe(false);
  await app.press("id:updates-check-btn");
  await app.waitFor("text:No updates published yet");
  expect(app.texts().some((text) => text.includes("No Stable release has been published yet."))).toBe(true);
  expect(app.shows("id:updates-retry-btn")).toBe(true);
  expect(app.texts().some((text) => text.includes("https://") || text.includes("HTTP 404"))).toBe(false);
  expect(app.texts().some((text) => text.includes("NSH runtime"))).toBe(false);
});

test("Release highlights show seven items before linking to the full notes", () => {
  const detail = "Pan and zoom a large project with less memory and smoother frame updates on macOS.";
  const highlights = Array.from({ length: 8 }, (_, index) => `- **Canvas improvement ${index + 1}.** ${detail}`);
  expect(formatReleaseNotesPreview(`## What's new\n\n${highlights.join("\n")}`)).toEqual({
    markdown: highlights.slice(0, 7).join("\n"),
    truncated: true,
    remainingCount: 1,
  });
});

test("Long release notes stay in a popover, truncate excess bullets, and link to GitHub release page", async () => {
  expect(releaseNotesPageUrl("1.4.0", "stable")).toBe("https://github.com/phgoff/lane/releases/tag/v1.4.0");
  expect(releaseNotesPageUrl("0.1.1-nightly.20261209.3", "nightly")).toBe(
    "https://github.com/phgoff/lane/releases/tag/nightly",
  );

  const nightlyShort = formatReleaseNotesPreview(
    "# Lane Nightly (0.1.1-nightly.20261209.3)\n\nAutomated rolling prerelease built from `main`.",
  );
  expect(nightlyShort).toEqual({
    markdown: "Automated rolling prerelease built from `main`.",
    truncated: false,
    remainingCount: 0,
  });

  const longBullets = [
    "# Lane v1.4.0",
    "- **Canvas zoom.** Smoother pinch gestures.",
    "- **Export picker.** Native macOS save sheet.",
    "- **Toast cards.** Cleaner icon alignment.",
    "- **Delete confirm.** Two-step guard for destructive actions.",
    "- **Input focus.** Eliminated macOS AutoFill flash.",
    "- **SQLite chat.** Faster thread switching.",
    "- **Figma import.** Preserves auto-layout padding.",
    "- **Theme undo.** In-place token updates without reload.",
    "**Full Changelog**: https://github.com/phgoff/lane/compare/v1.3.0...v1.4.0",
  ].join("\n");

  const preview = formatReleaseNotesPreview(longBullets);
  expect(preview?.truncated).toBe(true);
  expect(preview?.remainingCount).toBe(5);
  expect(preview?.markdown.includes("Full Changelog")).toBe(false);

  const app = await open("../App.tsx", {
    ...DESKTOP_OPTS,
    clock: {},
    modules: {
      ...DESKTOP_OPTS.modules,
      nsh: {
        appInfo: PACKAGED_APP_INFO,
      },
      "nsh/updater": {
        shellInfo: PACKAGED_SHELL_INFO,
        checkForUpdate: () => ({
          version: "1.4.0",
          notes: longBullets,
          url: "https://github.com/phgoff/lane/releases/download/v1.4.0/Lane-1.4.0-macos-aarch64.tar.gz",
          canInstall: true,
          shell: false,
        }),
      },
    },
  });

  await app.press("id:open-settings-btn");
  await app.press("id:settings-tab-updates");
  await app.press("id:updates-check-btn");
  await app.waitFor("text:Lane v1.4.0 is available");

  // Card stays compact with zero inline notes expansion until Release notes is clicked.
  expect(app.shows("id:updates-notes-popover")).toBe(false);
  expect(app.shows("id:updates-release-notes-btn")).toBe(true);

  await app.press("id:updates-release-notes-btn");
  await app.waitFor("id:updates-notes-popover");
  expect(app.shows("id:updates-notes-more-summary")).toBe(true);
  expect(app.shows("text:Plus 5 more changes.")).toBe(true);
  expect(app.shows("text:View full release notes")).toBe(true);

  await app.press("id:updates-notes-github-link");
  await app.waitUntil(() =>
    app.openedUrls().includes("https://github.com/phgoff/lane/releases/tag/v1.4.0"),
  );
});

test("autoInstallUpdates downloads in background and arms install-on-quit during quiet checks", async () => {
  let settings = makeTestSettings({ autoCheckUpdates: true, autoInstallUpdates: false });
  let downloadCalls = 0;
  let installOnQuitCalls = 0;
  const sampleUpdate = {
    version: "1.5.0",
    notes: "Background auto-install test.",
    url: "https://github.com/phgoff/lane/releases/download/v1.5.0/Lane-1.5.0-macos-aarch64.tar.gz",
    canInstall: true,
    shell: false,
  };

  try {
    setUpdaterAdapterForTests({
      appInfo: () => PACKAGED_APP_INFO,
      shellInfo: () => PACKAGED_SHELL_INFO,
      getSettings: () => settings,
      saveSettings: async (next) => {
        settings = next;
        return next;
      },
      checkForUpdate: async () => sampleUpdate,
      downloadUpdate: async () => {
        downloadCalls += 1;
      },
      installOnQuit: async () => {
        installOnQuitCalls += 1;
      },
    });

    // Enabling auto-install forces auto-check on; disabling auto-check clears auto-install.
    await setAutoCheckUpdates(false);
    expect(settings.autoCheckUpdates).toBe(false);
    expect(settings.autoInstallUpdates).toBe(false);
    await setAutoInstallUpdates(true);
    expect(settings.autoCheckUpdates).toBe(true);
    expect(settings.autoInstallUpdates).toBe(true);

    // Quiet background check automatically downloads and arms install-on-quit.
    await checkForAppUpdates({ quiet: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadCalls).toBe(1);
    expect(installOnQuitCalls).toBe(1);
    expect(updateState()).toMatchObject({
      kind: "ready",
      update: sampleUpdate,
      installOnQuitArmed: true,
    });
  } finally {
    resetUpdaterStateForTests();
    setUpdaterAdapterForTests(null);
  }
});
