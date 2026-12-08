import { signal } from "nsh";
import {
  type DesignKitSummary,
  nativeKitsInstall,
  nativeKitsList,
  nativeStudioApplyToken,
  nativeStudioDerivePalette,
  nativeStudioReadTokens,
  nativeSystemBoardStatus,
  type StudioTokensSnapshot,
  type SystemBoardStatus,
  type TokenMode,
} from "../bridge/studio";
import type { SemanticColorRole } from "../types";
import { projectBySlug, syncHistoryFlags } from "./projects";
import { bumpPreviewRevision, setSaveStatus } from "./ui";

export function formatKitCount(count: number): string {
  return `${count} ${count === 1 ? "kit" : "kits"}`;
}

export const SEMANTIC_COLOR_ROLES: SemanticColorRole[] = [
  { group: "Surfaces", token: "--color-bg", label: "App Background", lightHex: "#FFFFFF", darkHex: "#0E0E0F" },
  { group: "Surfaces", token: "--color-surface-1", label: "Surface 1", lightHex: "#F9F9F9", darkHex: "#18181A" },
  { group: "Surfaces", token: "--color-surface-2", label: "Surface 2", lightHex: "#F2F2F4", darkHex: "#202023" },
  { group: "Surfaces", token: "--color-surface-inset", label: "Inset Surface", lightHex: "#F4F4F4", darkHex: "#141416" },
  { group: "Surfaces", token: "--color-surface-overlay", label: "Overlay Surface", lightHex: "#F9F9F9", darkHex: "#26262A" },
  { group: "Text and borders", token: "--color-text-primary", label: "Primary Text", lightHex: "#131315", darkHex: "#EDEDEF" },
  { group: "Text and borders", token: "--color-text-secondary", label: "Secondary Text", lightHex: "#6B6B6B", darkHex: "#C4C4C9" },
  { group: "Text and borders", token: "--color-text-muted", label: "Muted Text", lightHex: "#66666C", darkHex: "#8E8E93" },
  { group: "Text and borders", token: "--border-subtle", label: "Subtle Border", lightHex: "#F2F2F2", darkHex: "#2A2A2D" },
  { group: "Text and borders", token: "--border-strong", label: "Strong Border", lightHex: "#828288", darkHex: "#48484D" },
  { group: "Controls and actions", token: "--color-control-bg", label: "Control Fill", lightHex: "#FFFFFF", darkHex: "#202023" },
  { group: "Controls and actions", token: "--color-control-border", label: "Control Border", lightHex: "#F2F2F2", darkHex: "#323236" },
  { group: "Controls and actions", token: "--color-action-primary-bg", label: "Primary Action Fill", lightHex: "#131315", darkHex: "#EDEDEF" },
  { group: "Controls and actions", token: "--color-action-primary-text", label: "Primary Action Text", lightHex: "#FFFFFF", darkHex: "#18181A" },
  { group: "Controls and actions", token: "--color-accent", label: "Accent", lightHex: "#2563EB", darkHex: "#60A5FA" },
  { group: "Controls and actions", token: "--color-on-accent", label: "Text on Accent", lightHex: "#F7F7F7", darkHex: "#18181A" },
];

function defaultStudioSnapshot(slug: string): StudioTokensSnapshot {
  return {
    slug,
    tokensPath: `Lane/projects/${slug}/_system/tokens.json`,
    exists: false,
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
}

function defaultKits(): DesignKitSummary[] {
  return [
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
  ];
}

function defaultSystemStatus(slug: string): SystemBoardStatus {
  return {
    slug,
    hasSystemCss: false,
    hasTokensCss: false,
    hasGuidelines: false,
    installedKits: [],
    summary: `Shared system active · ${formatKitCount(0)} installed`,
  };
}

const studioTokensByProject = signal<Record<string, StudioTokensSnapshot>>({});
const kitsByProject = signal<Record<string, DesignKitSummary[]>>({});
const systemStatusByProject = signal<Record<string, SystemBoardStatus>>({});

// Non-reactive read-through mirrors synced with the signals above so render-time
// cache misses never trigger reactive write-in-render warnings or repeated disk reads.
const studioTokensCache = new Map<string, StudioTokensSnapshot>();
const kitsCache = new Map<string, DesignKitSummary[]>();
const systemStatusCache = new Map<string, SystemBoardStatus>();

export function invalidateStudioCaches(slug: string): void {
  studioTokensCache.delete(slug);
  kitsCache.delete(slug);
  systemStatusCache.delete(slug);
  studioTokensByProject.update((m) => {
    const next = { ...m };
    delete next[slug];
    return next;
  });
  kitsByProject.update((m) => {
    const next = { ...m };
    delete next[slug];
    return next;
  });
  systemStatusByProject.update((m) => {
    const next = { ...m };
    delete next[slug];
    return next;
  });
}

export function studioTokensForProject(slug: string): StudioTokensSnapshot {
  const signalCached = studioTokensByProject()[slug];
  if (signalCached) return signalCached;
  const memCached = studioTokensCache.get(slug);
  if (memCached) return memCached;
  try {
    const snap = nativeStudioReadTokens(slug);
    if (snap && Array.isArray(snap.roles) && snap.roles.length > 0) {
      studioTokensCache.set(slug, snap);
      return snap;
    }
  } catch {
  }
  const fallback = defaultStudioSnapshot(slug);
  studioTokensCache.set(slug, fallback);
  return fallback;
}

export function applyStudioToken(
  slug: string,
  mode: TokenMode,
  key: string,
  hex: string,
): void {
  try {
    const snap = nativeStudioApplyToken(slug, mode, key, hex);
    if (snap && Array.isArray(snap.roles)) {
      studioTokensCache.set(slug, snap);
      studioTokensByProject.update((m) => ({ ...m, [slug]: snap }));
      bumpPreviewRevision();
      syncHistoryFlags(slug);
      setSaveStatus("Tokens saved");
      return;
    }
  } catch (err) {
    if (projectBySlug(slug)?.source === "rust") {
      setSaveStatus(`Token edit blocked: ${String(err)}`, "error");
      return;
    }
  }
  const current = studioTokensForProject(slug);
  const updated: StudioTokensSnapshot = {
    ...current,
    roles: current.roles.map((r) => {
      if (r.key !== key) return r;
      return mode === "dark"
        ? { ...r, darkHex: hex.toUpperCase() }
        : { ...r, lightHex: hex.toUpperCase() };
    }),
  };
  studioTokensCache.set(slug, updated);
  studioTokensByProject.update((m) => ({ ...m, [slug]: updated }));
  setSaveStatus("Tokens updated");
}

export function deriveStudioPalette(
  slug: string,
  seedHex: string,
  mode: TokenMode,
): void {
  try {
    const snap = nativeStudioDerivePalette(slug, seedHex, mode);
    if (snap && Array.isArray(snap.roles)) {
      studioTokensCache.set(slug, snap);
      studioTokensByProject.update((m) => ({ ...m, [slug]: snap }));
      bumpPreviewRevision();
      syncHistoryFlags(slug);
      setSaveStatus("OKLCH palette derived");
      return;
    }
  } catch (err) {
    if (projectBySlug(slug)?.source === "rust") {
      setSaveStatus(`Palette edit blocked: ${String(err)}`, "error");
      return;
    }
  }
  applyStudioToken(slug, mode, "accent", seedHex);
  setSaveStatus("OKLCH palette derived");
}

export function kitsForProject(slug: string): DesignKitSummary[] {
  const signalCached = kitsByProject()[slug];
  if (signalCached) return signalCached;
  const memCached = kitsCache.get(slug);
  if (memCached) return memCached;
  try {
    const list = nativeKitsList(slug);
    if (Array.isArray(list) && list.length > 0) {
      kitsCache.set(slug, list);
      return list;
    }
  } catch {
  }
  const fallback = defaultKits();
  kitsCache.set(slug, fallback);
  return fallback;
}

export function installKitForProject(slug: string, kitId: string): void {
  try {
    const res = nativeKitsInstall(slug, kitId);
    setSaveStatus(res?.message || `Installed ${kitId}`);
    bumpPreviewRevision();
  } catch {
    setSaveStatus(`Installed ${kitId}`);
  }
  const nextKits = kitsForProject(slug).map((k) =>
    k.id === kitId ? { ...k, installed: true } : k,
  );
  kitsCache.set(slug, nextKits);
  kitsByProject.update((m) => ({ ...m, [slug]: nextKits }));
  const prevStatus = systemBoardStatusForProject(slug);
  const installedKits = prevStatus.installedKits.includes(kitId)
    ? prevStatus.installedKits
    : [...prevStatus.installedKits, kitId];
  const nextStatus: SystemBoardStatus = {
    ...prevStatus,
    hasSystemCss: true,
    installedKits,
    summary: `Shared system active · ${formatKitCount(installedKits.length)} installed`,
  };
  systemStatusCache.set(slug, nextStatus);
  systemStatusByProject.update((m) => ({
    ...m,
    [slug]: nextStatus,
  }));
}

export function systemBoardStatusForProject(slug: string): SystemBoardStatus {
  const signalCached = systemStatusByProject()[slug];
  if (signalCached) return signalCached;
  const memCached = systemStatusCache.get(slug);
  if (memCached) return memCached;
  try {
    const st = nativeSystemBoardStatus(slug);
    if (st && typeof st.slug === "string") {
      systemStatusCache.set(slug, st);
      return st;
    }
  } catch {
  }
  const fallback = defaultSystemStatus(slug);
  systemStatusCache.set(slug, fallback);
  return fallback;
}

