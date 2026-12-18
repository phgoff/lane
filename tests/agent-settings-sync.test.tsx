import { expect, test } from "nsh/test";
import type { AcpHarnessInfo } from "../bridge/acp";
import type { LaneSettings } from "../bridge/core";
import {
  activeAcpHarness,
  applyAgentSettings,
  pickerHarnesses,
  syncAgentSettingsFromDisk,
} from "../store/agent";

function baseSettings(overrides: Partial<LaneSettings> = {}): LaneSettings {
  return {
    projectsRoot: "",
    cacheRoot: "",
    assetsRoot: "",
    defaultHarness: "custom-alpha",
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
    customHarnesses: [
      {
        id: "custom-alpha",
        label: "Alpha",
        command: "agy",
        args: ["acp", "--gemini-dir", "/tmp/alpha"],
        env: {},
        injectMcp: false,
        enabled: true,
        defaultModel: "gemini-4-neon",
        icon: "antigravity",
        modelPrefix: null,
      },
      {
        id: "custom-beta",
        label: "Beta",
        command: "agy",
        args: ["acp", "--gemini-dir", "/tmp/beta"],
        env: {},
        injectMcp: false,
        enabled: false,
        defaultModel: "gemini-4-neon",
        icon: "antigravity",
        modelPrefix: null,
      },
    ],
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

function listHarnessesFor(settings: LaneSettings): AcpHarnessInfo[] {
  return [
    {
      id: "opencode",
      label: "OpenCode",
      command: "opencode acp",
      available: true,
      custom: false,
      enabled: !(settings.disabledHarnesses ?? []).includes("opencode"),
      resolvedPath: "/opt/homebrew/bin/opencode",
    },
    ...(settings.customHarnesses ?? []).map((entry) => ({
      id: entry.id,
      label: entry.label,
      command: entry.command,
      available: true,
      custom: true,
      enabled: entry.enabled !== false,
      resolvedPath: `/usr/local/bin/${entry.command}`,
      defaultModel: entry.defaultModel,
      icon: entry.icon,
      modelPrefix: entry.modelPrefix,
    })),
  ];
}

test("syncAgentSettingsFromDisk updates enabled custom harnesses live and falls back when active harness is disabled", () => {
  let disk = baseSettings();
  const deps = {
    getSettings: () => disk,
    listHarnesses: () => listHarnessesFor(disk),
  };

  applyAgentSettings(undefined, deps);
  expect(activeAcpHarness()).toBe("custom-alpha");
  expect(pickerHarnesses().map((h) => h.id)).toEqual(["opencode", "custom-alpha"]);

  // Unchanged disk settings should be a fast no-op.
  expect(syncAgentSettingsFromDisk(deps)).toBe(false);

  // External sync enables Beta while keeping Alpha enabled -> active harness stays Alpha.
  disk = baseSettings({
    customHarnesses: (disk.customHarnesses ?? []).map((entry) => ({
      ...entry,
      enabled: true,
    })),
  });
  expect(syncAgentSettingsFromDisk(deps)).toBe(true);
  expect(activeAcpHarness()).toBe("custom-alpha");
  expect(pickerHarnesses().map((h) => h.id)).toEqual(["opencode", "custom-alpha", "custom-beta"]);

  // External sync disables Alpha and sets defaultHarness to Beta -> active harness falls back to Beta.
  disk = baseSettings({
    defaultHarness: "custom-beta",
    customHarnesses: (disk.customHarnesses ?? []).map((entry) => ({
      ...entry,
      enabled: entry.id === "custom-beta",
    })),
  });
  expect(syncAgentSettingsFromDisk(deps)).toBe(true);
  expect(activeAcpHarness()).toBe("custom-beta");
  expect(pickerHarnesses().map((h) => h.id)).toEqual(["opencode", "custom-beta"]);
  expect(syncAgentSettingsFromDisk(deps)).toBe(false);
});
