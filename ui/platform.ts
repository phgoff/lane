import { platform } from "nsh";

export interface ModifierFlagsLike {
  platform?: boolean;
  control?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export function isMacOs(os: string = platform.os): boolean {
  return os === "macos";
}

export function isWindowsOs(os: string = platform.os): boolean {
  return os === "windows";
}

export function isLinuxOs(os: string = platform.os): boolean {
  return os === "linux";
}

export function isDesktopOs(os: string = platform.os): boolean {
  return os === "macos" || os === "windows" || os === "linux";
}

/**
 * GTK4 (`nsh-platform-linux`) renders `corner-squircle` (`borderCurve: "continuous"`)
 * by disabling fast widget clipping, replaying clipped subtrees 7-11x through Bezier
 * masks, and baking offscreen shadows synchronously. Omit it on Linux so GTK4 uses
 * native `gsk::RoundedRect` clips and cached nine-slice shadows.
 */
export function squircleClass(os: string = platform.os): string {
  return isLinuxOs(os) ? "" : "corner-squircle";
}

export const SQUIRCLE = squircleClass();

export function continuousCurve(os: string = platform.os): "continuous" | "circular" {
  return isLinuxOs(os) ? "circular" : "continuous";
}

export const CONTINUOUS_CURVE = continuousCurve();

export function isPrimaryModifier(
  mods?: ModifierFlagsLike | null,
  os: string = platform.os,
): boolean {
  if (!mods) return false;
  return isMacOs(os) ? Boolean(mods.platform) : Boolean(mods.control);
}

const MAC_KEY_LABELS: Record<string, string> = {
  ctrl: "⌃",
  control: "⌃",
  alt: "⌥",
  option: "⌥",
  shift: "⇧",
  mod: "⌘",
  cmd: "⌘",
  meta: "⌘",
  enter: "↵",
  return: "↵",
  backspace: "⌫",
  delete: "⌫",
  esc: "Esc",
  escape: "Esc",
  space: "Space",
  tab: "⇥",
  "-": "−",
  minus: "−",
  plus: "+",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
};

const NON_MAC_KEY_LABELS: Record<string, string> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  mod: "Ctrl",
  cmd: "Ctrl",
  meta: "Super",
  enter: "Enter",
  return: "Enter",
  backspace: "Backspace",
  delete: "Del",
  esc: "Esc",
  escape: "Esc",
  space: "Space",
  tab: "Tab",
  "-": "-",
  minus: "-",
  plus: "+",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
};

const MAC_ORDER: Record<string, number> = {
  ctrl: 0,
  control: 0,
  alt: 1,
  option: 1,
  shift: 2,
  mod: 3,
  cmd: 3,
  meta: 3,
};

const NON_MAC_ORDER: Record<string, number> = {
  mod: 0,
  cmd: 0,
  ctrl: 0,
  control: 0,
  alt: 1,
  option: 1,
  shift: 2,
  meta: 3,
};

function formatSingleCombo(combo: string, mac: boolean): string {
  const trimmed = combo.trim();
  const normalized = trimmed.endsWith("++") ? `${trimmed.slice(0, -1)}plus` : trimmed;
  const rawParts = normalized
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (rawParts.length === 0) return combo.trim();
  const order = mac ? MAC_ORDER : NON_MAC_ORDER;
  const labels = mac ? MAC_KEY_LABELS : NON_MAC_KEY_LABELS;
  const mods: string[] = [];
  const keys: string[] = [];
  for (const part of rawParts) {
    const lower = part.toLowerCase();
    if (lower in order) mods.push(lower);
    else keys.push(part);
  }
  mods.sort((a, b) => (order[a] ?? 9) - (order[b] ?? 9));
  const formattedMods = mods.map((m) => labels[m] ?? m);
  const formattedKeys = keys.map((k) => {
    const lower = k.toLowerCase();
    if (lower in labels) return labels[lower] ?? k;
    return k.length === 1 ? k.toUpperCase() : k;
  });
  if (mac) return [...formattedMods, ...formattedKeys].join("");
  return [...formattedMods, ...formattedKeys].join("+");
}

/** Formats canonical shortcuts like `"mod+shift+z"` or `"mod++ / mod+- / mod+0"` per OS. */
export function formatShortcut(combo: string, os: string = platform.os): string {
  const mac = isMacOs(os);
  return combo
    .split(" / ")
    .map((part) => formatSingleCombo(part, mac))
    .join(" / ");
}

/** Cross-platform filename basename handling both `/` and `\` separators. */
export function basenamePath(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  if (!trimmed) return filePath;
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

/** Cross-platform parent directory handling both `/` and `\` separators. */
export function dirnamePath(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return trimmed.slice(0, 1);
  if (idx === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, idx);
}
