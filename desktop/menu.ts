import { colorScheme, keymap, setColorScheme } from "nsh";
import { isAvailable, Menu, type MenuItem } from "nsh/desktop";
import { closeProjectTab, nav, openProjectsHome } from "../nav";
import {
  refreshProjectsFromCore,
  openSettingsDialog,
  INSPECTOR_SHORTCUTS,
  setInspectorTab,
  toggleChatDrawer,
  toggleCommandPalette,
  toggleRaceBoard,
  toggleRightInspector,
} from "../store";

let menuInitialized = false;

export function installDesktopMenu(): void {
  if (menuInitialized) return;
  menuInitialized = true;

  try {
    keymap.bind("mod+k", toggleCommandPalette, { when: "always", scope: "app" });
  } catch (err) {
    console.warn("Could not register the command palette shortcut", err);
  }
  if (!isAvailable) return;

  const items: MenuItem[] = [
    {
      label: "Lane",
      submenu: [
        { label: "About Lane", role: "about" },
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
    },
    {
      label: "File",
      submenu: [
        {
          label: "Projects Index",
          onSelect: () => {
            openProjectsHome();
          },
        },
        {
          label: "Reload Projects",
          shortcut: "mod+shift+r",
          onSelect: () => refreshProjectsFromCore(),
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
      ],
    },
    {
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
    },
    {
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
    },
  ];

  try {
    Menu.setApplicationMenu(items);
  } catch (err) {
    console.warn("Could not register the application menu", err);
  }
}
