import { glassStyle } from "../ui/glass";
import { colorScheme, setColorScheme, Text, token, View } from "nsh";
import { Button, Command, type CommandItem } from "nsh/base";
import { openProjectsHome } from "../nav";
import {
  canRedo,
  canUndo,
  checkForAppUpdates,
  closeCommandPalette,
  compactChatSession,
  compactionBlockedReason,
  currentThemePreviewMode,
  deriveStudioPalette,
  openChatDrawer,
  openProjectFolder,
  redoProject,
  refreshProjectsFromCore,
  openSettingsDialog,
  projectBySlug,
  INSPECTOR_SHORTCUTS,
  setInspectorTab,
  showToast,
  studioTokensForProject,
  toggleChatDrawer,
  toggleLeftSidebar,
  toggleRaceBoard,
  activeFrameId,
  buildFrameCodeExport,
  copyExportedCode,
  exportWorkspaceHtml,
  exportFrameToPng,
  requestExportDialog,
  requestImportDialog,
  toggleRightInspector,
  undoProject,
} from "../store";
import { formatShortcut, UiButton, UiIcon, SQUIRCLE } from "../ui";

function formatShortcutHint(shortcut?: string | null): string {
  if (!shortcut) return "";
  return formatShortcut(shortcut);
}

export function CommandPalette(props: { slug: string }) {
  const items = (): CommandItem[] => [
    ...INSPECTOR_SHORTCUTS.map(({ tab, label, shortcut, keywords }) => ({
      id: `tab-${tab}`,
      label: `Switch to ${label} tab`,
      group: "Navigation",
      shortcut,
      keywords: [...keywords],
    })),
    {
      id: "toggle-chat",
      label: "Toggle chat",
      group: "Agent",
      shortcut: "mod+j",
      keywords: ["acp", "chat", "mcp", "agent"],
    },
    {
      id: "compact-chat",
      label: "Compact chat context",
      group: "Agent",
      disabled: Boolean(compactionBlockedReason(props.slug)),
      keywords: ["compact", "context", "summarize", "tokens", "thread"],
    },
    {
      id: "toggle-race",
      label: "Open Race Board",
      group: "Agent",
      shortcut: "mod+r",
      keywords: ["race", "compare", "candidates", "promote"],
    },
    {
      id: "derive-oklch",
      label: "Generate palette from accent",
      group: "Studio",
      keywords: ["palette", "oklch", "tokens", "contrast"],
    },
    {
      id: "undo",
      label: "Undo last change",
      group: "History",
      shortcut: "mod+z",
      disabled: !canUndo(),
    },
    {
      id: "redo",
      label: "Redo last change",
      group: "History",
      shortcut: "mod+shift+z",
      disabled: !canRedo(),
    },
    {
      id: "toggle-sidebar",
      label: "Toggle chat sidebar",
      group: "View",
      shortcut: "mod+\\",
    },
    {
      id: "toggle-inspector",
      label: "Toggle right inspector",
      group: "View",
      shortcut: "mod+shift+i",
    },
    {
      id: "toggle-appearance",
      label:
        colorScheme() === "dark"
          ? "Switch to Light appearance"
          : "Switch to Dark appearance",
      group: "View",
      shortcut: "mod+shift+d",
    },
    {
      id: "open-settings",
      label: "Open settings",
      group: "App",
      shortcut: "mod+,",
      keywords: ["agents", "mcp", "paths", "preferences"],
    },
    {
      id: "check-updates",
      label: "Check for updates",
      group: "App",
      keywords: ["update", "version", "upgrade", "release", "nightly"],
    },
    {
      id: "import-figma",
      label: "Import from Figma…",
      group: "Import",
      keywords: ["figma", "url", "design", "frames", "import"],
    },
    {
      id: "import-paste",
      label: "Import SVG, HTML, or Figma JSON…",
      group: "Import",
      keywords: ["paste", "svg", "html", "json", "tokens", "import"],
    },
    {
      id: "import-files",
      label: "Import local files or tokens…",
      group: "Import",
      keywords: ["file", "html", "svg", "css", "dtcg", "tokens", "import"],
    },
    {
      id: "export-studio",
      label: "Export frames, code, or tokens…",
      group: "Export",
      keywords: ["export", "html", "figma", "svg", "react", "tailwind", "swiftui", "tokens", "png"],
    },
    {
      id: "copy-for-figma",
      label: "Copy frame for Figma (SVG)",
      group: "Export",
      disabled: !activeFrameId(),
      keywords: ["figma", "svg", "copy", "vector", "paste"],
    },
    {
      id: "export-tokens",
      label: "Export design tokens…",
      group: "Export",
      keywords: ["tokens", "css", "tailwind", "swiftui", "dtcg", "figma", "variables"],
    },
    {
      id: "export-html",
      label: "Export HTML",
      group: "Export",
      disabled: !activeFrameId(),
    },
    {
      id: "export-prototype",
      label: "Export HTML prototype",
      group: "Export",
      disabled: (projectBySlug(props.slug)?.project.frames.filter((frame) => !frame.hidden).length ?? 0) < 2,
    },
    {
      id: "export-png",
      label: "Export frame as PNG",
      group: "Export",
      disabled: !activeFrameId(),
    },
    {
      id: "open-project-folder",
      label: "Open project folder",
      group: "Project",
      disabled: !(projectBySlug(props.slug)?.projectDir ?? "").trim(),
      keywords: ["folder", "finder", "directory", "path", "reveal", "explorer"],
    },
    {
      id: "reload-projects",
      label: "Reload projects",
      group: "Project",
      shortcut: "mod+shift+r",
    },
    {
      id: "back-projects",
      label: "Back to projects",
      group: "Project",
    },
  ];

  const runDeriveOklch = () => {
    const snap = studioTokensForProject(props.slug);
    const accent = snap.roles.find((r) => r.key === "accent");
    const mode = currentThemePreviewMode();
    const seed = mode === "dark" ? accent?.darkHex : accent?.lightHex;
    if (seed) {
      deriveStudioPalette(props.slug, seed, mode);
    }
    setInspectorTab("theme");
  };

  const commandHandlers: Record<string, () => void> = {
    "toggle-chat": () => toggleChatDrawer(),
    "compact-chat": () => {
      const res = compactChatSession(props.slug);
      if (!res.ok) showToast(res.reason, "info");
      else openChatDrawer();
    },
    "toggle-race": () => toggleRaceBoard(),
    "open-settings": () => openSettingsDialog(),
    "check-updates": () => {
      openSettingsDialog("updates");
      void checkForAppUpdates({ quiet: false });
    },
    "import-figma": () => requestImportDialog("figma"),
    "import-paste": () => requestImportDialog("paste"),
    "import-files": () => requestImportDialog("files"),
    "export-studio": () => requestExportDialog("html"),
    "copy-for-figma": () => {
      const fid = activeFrameId();
      if (!fid) return;
      const preview = buildFrameCodeExport(props.slug, fid, "figma-svg", currentThemePreviewMode());
      if (preview.ok) {
        void copyExportedCode(preview.data.code, "Figma SVG");
      } else {
        showToast(preview.error, "error");
      }
    },
    "export-tokens": () => requestExportDialog("tokens"),
    "export-html": () => exportWorkspaceHtml(props.slug),
    "export-prototype": () => exportWorkspaceHtml(props.slug, true),
    "export-png": () => {
      const fid = activeFrameId();
      if (fid) void exportFrameToPng(props.slug, fid);
    },
    "derive-oklch": runDeriveOklch,
    undo: () => undoProject(props.slug),
    redo: () => redoProject(props.slug),
    "toggle-sidebar": () => toggleLeftSidebar(),
    "toggle-inspector": () => toggleRightInspector(),
    "toggle-appearance": () => setColorScheme(colorScheme() === "dark" ? "light" : "dark"),
    "open-project-folder": () => openProjectFolder(props.slug),
    "reload-projects": () => refreshProjectsFromCore(),
    "back-projects": () => openProjectsHome(),
  };

  const handleSelect = (id: string) => {
    closeCommandPalette();
    const targetTab = INSPECTOR_SHORTCUTS.find(({ tab }) => id === `tab-${tab}`);
    if (targetTab) {
      setInspectorTab(targetTab.tab);
      return;
    }
    commandHandlers[id]?.();
  };

  return (
    <View
      class="items-center absolute inset-0"
    >
      <Button
        onPress={closeCommandPalette}
        accessibilityLabel="Dismiss Command Palette"
        class="bg-black/25 absolute inset-0"
      />

      <View
        class={`overflow-hidden border mt-16 w-130 max-h-115 rounded-[14px] ${SQUIRCLE} shadow-md`}
        style={glassStyle()}
      >
        <View class="h-10 flex-row items-center justify-between border-b border-hairline px-3.5">
          <View class="flex-row items-center gap-2">
            <UiIcon name="Command" size={13} tone="muted-foreground" />
            <Text
              class={`text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
            >
              Command palette
            </Text>
          </View>
          <UiButton
            label="Close"
            size="sm"
            variant="ghost"
            onPress={closeCommandPalette}
          />
        </View>

        <Command
          items={items()}
          searchable
          filterable
          autoFocus
          placeholder="Type a command…"
          searchPrefix={
            <UiIcon name="Search" size={14} tone="muted-foreground" />
          }
          searchBarClass="h-10 flex-row items-center gap-2 border-b border-hairline px-3.5"
          searchClass="flex-1 bg-transparent text-foreground text-(--type-body-size)/(--type-body-leading)"
          listClass="max-h-80 py-1.5"
          groupClass="px-3.5 pt-2.5 pb-1 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)"
          separatorClass="my-1 mx-3 h-px bg-hairline"
          itemClass="mx-2 h-8 flex-row items-center justify-between rounded-md px-2.5 text-foreground hover:bg-dropdown-hover/15 focus:bg-selection-row disabled:opacity-40 text-(--type-control-size)/(--type-control-leading)"
          renderItem={(entry) => (
            <View class="flex-1 flex-row items-center justify-between gap-3">
              <Text
                class="flex-1 text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1"
              >
                {entry.label}
              </Text>
              <If when={Boolean(entry.shortcutLabel || entry.shortcut)}>
                <View
                  class={`bg-field px-1.5 py-0.5 rounded-sm ${SQUIRCLE}`}
                >
                  <Text
                    class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
                  >
                    {entry.shortcutLabel || formatShortcutHint(entry.shortcut ?? undefined)}
                  </Text>
                </View>
              </If>
            </View>
          )}
          empty={
            <View class="items-center py-8">
              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                No matching commands
              </Text>
            </View>
          }
          onSelect={(e) => handleSelect(e.id)}
          onCancel={closeCommandPalette}
        />
      </View>
    </View>
  );
}
