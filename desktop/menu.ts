import { colorScheme, keymap, setColorScheme } from "nsh";
import { isAvailable, Menu, type MenuItem } from "nsh/desktop";
import { closeProjectTab, nav, openProjectsHome } from "../nav";
import {
  checkForAppUpdates,
  INSPECTOR_SHORTCUTS,
  invalidateProjectCaches,
  openProjectFolder,
  openSettingsDialog,
  refreshProjectsFromCore,
  requestExportDialog,
  requestImportDialog,
  setInspectorTab,
  toggleChatDrawer,
  toggleCommandPalette,
  toggleRaceBoard,
  toggleRightInspector,
} from "../store";
import { isMacOs } from "../ui";

let menuInitialized = false;

function triggerCheckForUpdates(): void {
  openSettingsDialog("updates");
  void checkForAppUpdates({ quiet: false });
}

function buildMacAppMenu(): MenuItem {
  return {
    label: "Lane",
    submenu: [
      { label: "About Lane", role: "about" },
      {
        label: "Check for Updates…",
        onSelect: triggerCheckForUpdates,
      },
      { type: "separator" },
      {
        label: "Command Palette…",
        onSelect: () => toggleCommandPalette(),
      },
      {
        label: "Settings…",
        shortcut: "mod+,",
        when: "always",
        onSelect: () => openSettingsDialog(),
      },
      { type: "separator" },
      { label: "Hide Lane", role: "hide" },
      { label: "Quit Lane", role: "quit" },
    ],
  };
}

function buildFileMenu(mac: boolean): MenuItem {
  return {
    label: "File",
    submenu: [
      {
        label: "Projects Index",
        onSelect: () => {
          openProjectsHome();
        },
      },
      {
        label: "Open Project Folder",
        onSelect: () => {
          const route = nav.routes().at(-1);
          if (route?.name === "workspace") {
            openProjectFolder(route.slug);
          }
        },
      },
      {
        label: "Reload Projects",
        shortcut: "mod+shift+r",
        onSelect: () => {
          const route = nav.routes().at(-1);
          if (route?.name === "workspace") {
            invalidateProjectCaches(route.slug);
          } else {
            refreshProjectsFromCore();
          }
        },
      },
      { type: "separator" },
      {
        label: "Import…",
        onSelect: () => {
          if (nav.routes().at(-1)?.name === "workspace") {
            requestImportDialog("figma");
          }
        },
      },
      {
        label: "Export…",
        onSelect: () => {
          if (nav.routes().at(-1)?.name === "workspace") {
            requestExportDialog("html");
          }
        },
      },
      { type: "separator" },
      {
        label: "Close Project",
        shortcut: "mod+w",
        when: "always",
        onSelect: () => {
          const route = nav.routes().at(-1);
          if (route?.name === "workspace") {
            closeProjectTab(route.slug);
          }
        },
      },
      ...(!mac
        ? [
            { type: "separator" } as const,
            {
              label: "Command Palette…",
              onSelect: () => toggleCommandPalette(),
            },
            {
              label: "Settings…",
              shortcut: "mod+,",
              when: "always" as const,
              onSelect: () => openSettingsDialog(),
            },
            { type: "separator" } as const,
            { label: "Quit Lane", role: "quit" as const },
          ]
        : []),
    ],
  };
}

function buildEditMenu(): MenuItem {
  return {
    label: "Edit",
    submenu: [
      { label: "Undo", role: "undo", when: "auto" },
      { label: "Redo", role: "redo", when: "auto" },
      { type: "separator" },
      { label: "Cut", role: "cut", when: "auto" },
      { label: "Copy", role: "copy", when: "auto" },
      { label: "Paste", role: "paste", when: "auto" },
      { label: "Select All", role: "selectAll" },
    ],
  };
}

function buildStudioMenu(): MenuItem {
  return {
    label: "Studio",
    submenu: [
      ...INSPECTOR_SHORTCUTS.map(({ tab, label, shortcut }) => ({
        label: `${label} Tab`,
        shortcut,
        onSelect: () => setInspectorTab(tab),
      })),
      { type: "separator" },
      {
        label: "Toggle Agent Chat",
        shortcut: "mod+j",
        onSelect: () => toggleChatDrawer(),
      },
      {
        label: "Toggle Race Board",
        shortcut: "mod+r",
        onSelect: () => toggleRaceBoard(),
      },
      { type: "separator" },
      {
        label: "Toggle Chat Sidebar",
        shortcut: "mod+\\",
        onSelect: () => toggleChatDrawer(),
      },
      {
        label: "Toggle Inspector",
        shortcut: "mod+shift+i",
        onSelect: () => toggleRightInspector(),
      },
      {
        label: "Toggle Light / Dark Mode",
        shortcut: "mod+shift+d",
        onSelect: () =>
          setColorScheme(colorScheme() === "dark" ? "light" : "dark"),
      },
    ],
  };
}

function buildHelpMenu(): MenuItem {
  return {
    label: "Help",
    submenu: [
      {
        label: "Check for Updates…",
        onSelect: triggerCheckForUpdates,
      },
      { type: "separator" },
      {
        label: "About Lane",
        onSelect: () => openSettingsDialog("updates"),
      },
    ],
  };
}

export function buildApplicationMenuItems(mac = isMacOs()): MenuItem[] {
  if (mac) {
    return [
      buildMacAppMenu(),
      buildFileMenu(true),
      buildEditMenu(),
      buildStudioMenu(),
    ];
  }
  return [
    buildFileMenu(false),
    buildEditMenu(),
    buildStudioMenu(),
    buildHelpMenu(),
  ];
}

export function installDesktopMenu(): void {
  if (menuInitialized) return;
  menuInitialized = true;

  try {
    keymap.bind("mod+k", toggleCommandPalette, { when: "always", scope: "app" });
  } catch (err) {
    console.warn("Could not register the command palette shortcut", err);
  }
  if (!isAvailable) return;

  try {
    Menu.setApplicationMenu(buildApplicationMenuItems());
  } catch (err) {
    console.warn("Could not register the application menu", err);
  }
}
