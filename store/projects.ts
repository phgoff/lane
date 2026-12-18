import { batch, colorScheme, platform, signal, untracked, type Signal } from "nsh";
import {
  nativeCanRedo, nativeCanUndo, nativeCreateProjectOnDisk, nativeDeleteFrameElement,
  nativeDuplicateProjectOnDisk, nativeExportFramePng, nativeExportHtml, nativeFrameServerOrigin,
  nativeHistoryTurnState, nativeListProjects, nativeLoadFrameHtml, nativePickSavePath,
  nativeProjectFileRevisions, nativeProjectRevision, nativeResolveDesignRoot,
  nativeRestartFrameServer, nativeRestoreProject, nativeSaveFrameHtml, nativeSaveManifestCoalesced,
  nativeSaveManifestWithFrames, nativeStartFrameServer, nativeWriteLockState,
} from "../bridge/core";
import type { DesignDevice, DesignFrame, DesignProject, DesignProjectSummary, FrameStatus, WriteLockState } from "../types";
import { canvasClipboard, type ClipboardFrameItem } from "./clipboard";
import { isAgentBusy, racesForProject, refreshRacesForProject, syncTurnRevertedFlags } from "./agent";
import { refreshCommentsFromDisk, refreshReferencesFromDisk } from "./comments-refs";
import { invalidateStudioCaches } from "./studio";
import { cloneFrameSnapshots } from "./snapshots";
import {
  activeFrameId, activePageId, bumpPreviewRevision, currentPreviewRevision, pruneFrameLayerState,
  selectedFrameIds, setActiveFrameId, setActivePageId, setActiveProjectSlug, setPickedElement,
  setSaveStatus, setSelectedFrameIds,
} from "./ui";

export * from "./comments-refs";
export {
  dispatchWebViewMessage, handleWebViewBridgeMessage, parseWebViewMessage,
  type BridgeSource, type BridgeTarget, type WebViewMessage,
} from "./webview-bridge";

const DEFAULT_DEVICE_DIMS: Record<DesignDevice, { width: number; height: number; profile: string }> = {
  desktop: { width: 1440, height: 900, profile: "mac-window" },
  web: { width: 1280, height: 832, profile: "web" },
  ios: { width: 393, height: 852, profile: "iphone-15" },
};

const projects = signal<DesignProjectSummary[]>([]);
const designRootPath = signal("~/Lane/projects");
const loopbackOrigin = signal<string | null>(null);
const loadingProjects = signal(false);
const lockState = signal<WriteLockState>("idle");
const canUndoFlag = signal(false);
const canRedoFlag = signal(false);
const topUndoTurnIdFlag = signal<string | null>(null);
const topRedoTurnIdFlag = signal<string | null>(null);
const fileRevisionsByProject = signal<Record<string, Record<string, string>>>({});

type LocalHistoryStep = { kind: "manifest"; project: DesignProject } | { kind: "html"; file: string; html: string };
type FrameBox = Pick<DesignFrame, "x" | "y" | "width" | "height">;
type StepDir = "right" | "down" | "up" | "left";

const localUndoStacks: Record<string, LocalHistoryStep[]> = {};
const localRedoStacks: Record<string, LocalHistoryStep[]> = {};
const lastKnownFrameHtml: Record<string, string> = {};
const EDIT_COALESCE_MS = 1200;
const DISCRETE_HTML_EDITS = new Set(["delete", "paste", "duplicate", "quickAdd", "text", "position"]);
let lastEditMeta: { key: string; ts: number } | null = null;
const lastRevisions: Record<string, string> = {};

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const touchProject = (project: DesignProject, patch: Partial<DesignProject>): DesignProject => ({
  ...project, ...patch, updated: new Date().toISOString(),
});

function shouldCoalesceEdit(key: string, now: number, forceCheckpoint: boolean): boolean {
  return !forceCheckpoint && lastEditMeta !== null && lastEditMeta.key === key && now - lastEditMeta.ts < EDIT_COALESCE_MS;
}

function recordLocalHistory(slug: string, step: LocalHistoryStep): void {
  localUndoStacks[slug] = [...(localUndoStacks[slug] ?? []), step].slice(-50);
  localRedoStacks[slug] = [];
}

export const allProjects = () => projects();
export const projectBySlug = (slug: string) => projects().find((item) => item.slug === slug);
export function seedProjectInMemory(entry: DesignProjectSummary): void {
  projects.update((prev) => [entry, ...prev.filter((p) => p.slug !== entry.slug)]);
}
export const currentDesignRoot = () => designRootPath();
export const currentLoopbackOrigin = () => loopbackOrigin();
export const currentFrameServerOrigin = () => loopbackOrigin();
export const isLoadingProjects = () => loadingProjects();
export const currentWriteLock = () => lockState();
export const canUndo = () => canUndoFlag();
export const canRedo = () => canRedoFlag();
export const topUndoTurnId = () => topUndoTurnIdFlag();
export const topRedoTurnId = () => topRedoTurnIdFlag();

export function restartFrameServer(): string | null {
  try {
    const origin = nativeRestartFrameServer();
    if (origin) {
      loopbackOrigin.set(origin);
      refreshProjectsFromCore();
      bumpPreviewRevision();
      return origin;
    }
  } catch {}
  return loopbackOrigin();
}

export function syncHistoryFlags(slug: string): void {
  if (projectBySlug(slug)?.source === "rust") {
    const turnState = nativeHistoryTurnState(slug);
    batch(() => {
      canUndoFlag.set(nativeCanUndo(slug));
      canRedoFlag.set(nativeCanRedo(slug));
      topUndoTurnIdFlag.set(turnState.topUndoTurnId);
      topRedoTurnIdFlag.set(turnState.topRedoTurnId);
      lockState.set(nativeWriteLockState(slug));
    });
    syncTurnRevertedFlags(slug, turnState);
    return;
  }
  batch(() => {
    canUndoFlag.set((localUndoStacks[slug]?.length ?? 0) > 0);
    canRedoFlag.set((localRedoStacks[slug]?.length ?? 0) > 0);
    topUndoTurnIdFlag.set(null);
    topRedoTurnIdFlag.set(null);
  });
}

export function selectProjectDefaults(slug: string, previousPageId?: string): void {
  const found = projectBySlug(slug);
  if (!found) return;
  const pages = found.project.pages;
  const pageId = pages.find((page) => page.id === previousPageId)?.id ?? pages[0]?.id ?? "page-1";
  batch(() => {
    setActiveProjectSlug(slug);
    setActivePageId(pageId);
    setActiveFrameId(null);
  });
  syncHistoryFlags(slug);
  refreshCommentsFromDisk(slug);
  refreshReferencesFromDisk(slug);
}

const SPATIAL_GAP = 80;
const SPATIAL_CELL = 1024;
type PageSpatialState = { minX: number; maxX: number; minY: number; maxY: number; cells: Map<string, DesignFrame[]> };

const rectsOverlap = (a: FrameBox, b: FrameBox, pad = 0): boolean =>
  a.x < b.x + b.width + pad && a.x + a.width + pad > b.x &&
  a.y < b.y + b.height + pad && a.y + a.height + pad > b.y;

function cellRange(box: FrameBox): [number, number, number, number] {
  const cx0 = Math.floor(box.x / SPATIAL_CELL);
  const cy0 = Math.floor(box.y / SPATIAL_CELL);
  return [
    cx0, Math.min(cx0 + 16, Math.floor((box.x + box.width) / SPATIAL_CELL)),
    cy0, Math.min(cy0 + 16, Math.floor((box.y + box.height) / SPATIAL_CELL)),
  ];
}

function hasGridOverlap(state: PageSpatialState, frame: DesignFrame): boolean {
  if (
    frame.x >= state.maxX || frame.x + frame.width <= state.minX ||
    frame.y >= state.maxY || frame.y + frame.height <= state.minY
  ) {
    return false;
  }
  const [cx0, cx1, cy0, cy1] = cellRange(frame);
  for (let cx = cx0; cx <= cx1; cx++) {
    for (let cy = cy0; cy <= cy1; cy++) {
      const bucket = state.cells.get(`${cx},${cy}`);
      if (bucket?.some((other) => rectsOverlap(frame, other))) return true;
    }
  }
  return false;
}

function insertIntoGrid(pageState: Map<string, PageSpatialState>, placed: DesignFrame): void {
  let state = pageState.get(placed.page);
  if (!state) {
    state = {
      minX: placed.x, maxX: placed.x + placed.width,
      minY: placed.y, maxY: placed.y + placed.height,
      cells: new Map(),
    };
    pageState.set(placed.page, state);
  } else {
    state.minX = Math.min(state.minX, placed.x);
    state.maxX = Math.max(state.maxX, placed.x + placed.width);
    state.minY = Math.min(state.minY, placed.y);
    state.maxY = Math.max(state.maxY, placed.y + placed.height);
  }
  const [px0, px1, py0, py1] = cellRange(placed);
  for (let cx = px0; cx <= px1; cx++) {
    for (let cy = py0; cy <= py1; cy++) {
      const key = `${cx},${cy}`;
      const bucket = state.cells.get(key) ?? [];
      if (bucket.length === 0) state.cells.set(key, bucket);
      bucket.push(placed);
    }
  }
}

function repairOverlappingFramePlacement(project: DesignProject): DesignProject {
  let changed = false;
  const pageState = new Map<string, PageSpatialState>();
  const frames = project.frames.map((frame) => {
    const state = pageState.get(frame.page);
    let placed = frame;
    if (state && hasGridOverlap(state, frame)) {
      placed = { ...frame, x: state.maxX + SPATIAL_GAP };
      changed = true;
    }
    insertIntoGrid(pageState, placed);
    return placed;
  });
  return changed ? { ...project, frames } : project;
}

export function refreshProjectsFromCore(): void {
  loadingProjects.set(true);
  try {
    const root = nativeResolveDesignRoot();
    designRootPath.set(root);
    loopbackOrigin.set(nativeFrameServerOrigin() ?? nativeStartFrameServer());
    const loaded = nativeListProjects();
    if (Array.isArray(loaded) && loaded.length > 0) {
      const repaired = loaded.map((entry) => {
        const project = repairOverlappingFramePlacement(entry.project);
        if (project === entry.project || entry.source !== "rust") return entry;
        try {
          return { ...entry, project: nativeSaveManifestCoalesced(entry.slug, project, false) ?? project };
        } catch {
          return { ...entry, project };
        }
      });
      projects.set(repaired);
      setSaveStatus("Saved");
    } else if (Array.isArray(loaded)) {
      projects.set([]);
    }
  } catch {} finally {
    loadingProjects.set(false);
  }
}

function refreshFileRevisionsDiff(slug: string): "changed" | "same" | "failed" {
  try {
    const next = nativeProjectFileRevisions(slug);
    if (!next || typeof next !== "object") return "failed";
    const prev = fileRevisionsByProject()[slug] ?? {};
    const nextKeys = Object.keys(next);
    const changed = nextKeys.length !== Object.keys(prev).length || nextKeys.some((k) => prev[k] !== next[k]);
    if (changed) fileRevisionsByProject.update((m) => ({ ...m, [slug]: next }));
    return changed ? "changed" : "same";
  } catch {
    return "failed";
  }
}

export function refreshFileRevisions(slug: string): boolean {
  return refreshFileRevisionsDiff(slug) !== "failed";
}

export function fileRevisionsForProject(slug: string): Readonly<Record<string, string>> | undefined {
  return fileRevisionsByProject()[slug];
}

export async function pickExportSavePath(defaultName: string, defaultDir?: string): Promise<string | null> {
  try { return await nativePickSavePath(defaultName, defaultDir); } catch { return null; }
}

const bumpProjectFilePreviews = (slug: string) => {
  if (!refreshFileRevisions(slug)) bumpPreviewRevision();
};

export function syncAfterLocalTokenWrite(slug: string): void {
  if (refreshFileRevisionsDiff(slug) === "failed") bumpPreviewRevision();
  try {
    const rev = nativeProjectRevision(slug);
    if (rev) lastRevisions[slug] = rev;
  } catch {}
  syncHistoryFlags(slug);
}

export function invalidateProjectCaches(slug: string): void {
  lastEditMeta = null;
  refreshProjectsFromCore();
  refreshCommentsFromDisk(slug);
  refreshReferencesFromDisk(slug);
  invalidateStudioCaches(slug);
  syncHistoryFlags(slug);
  bumpProjectFilePreviews(slug);
}

const lastRevisionSyncAt: Record<string, number> = {};
const REVISION_SYNC_COALESCE_MS = 250;

export function syncProjectRevision(slug: string): boolean {
  const now = Date.now();
  if (lastRevisions[slug] && now - (lastRevisionSyncAt[slug] ?? 0) < REVISION_SYNC_COALESCE_MS) {
    return false;
  }
  lastRevisionSyncAt[slug] = now;
  try {
    const rev = nativeProjectRevision(slug);
    if (!rev) return false;
    const prev = lastRevisions[slug];
    lastRevisions[slug] = rev;
    if (!prev) { refreshFileRevisions(slug); return false; }
    if (prev !== rev) { invalidateProjectCaches(slug); return true; }
  } catch {}
  return false;
}

function starterFrameHtml(title: string, id: string, profile: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <link rel="stylesheet" href="../_system/tokens.css" />
    <link rel="stylesheet" href="../_system/system.css" />
  </head>
  <body data-frame-id="${id}" style="margin:0;padding:24px;background:var(--color-bg, #ffffff);color:var(--color-text-primary, #18181a);font-family:-apple-system,BlinkMacSystemFont,sans-serif;">
    <main class="device-screen device-profile-${profile}" data-device-profile="${profile}">
      <h1 style="margin:0 0 8px;font-size:20px;font-weight:500;">${title}</h1>
      <p style="margin:0;font-size:14px;color:var(--color-text-secondary, #545458);">Edit elements in the inspector or double-click any text to edit inline.</p>
    </main>
  </body>
</html>
`;
}

const publishManifest = (slug: string, project: DesignProject) =>
  projects.update((entries) => entries.map((entry) => (entry.slug === slug ? { ...entry, project } : entry)));

function commitManifestUpdate(
  slug: string,
  prevProject: DesignProject,
  nextProject: DesignProject,
  recordCheckpoint: boolean,
  newFiles: Array<{ file: string; html: string }> = [],
): boolean {
  const entry = projectBySlug(slug);
  if (!entry || isAgentBusy(slug)) return false;
  if (entry.source === "rust") {
    try {
      const saved = newFiles.length > 0
        ? nativeSaveManifestWithFrames(slug, nextProject, newFiles)
        : nativeSaveManifestCoalesced(slug, nextProject, recordCheckpoint);
      batch(() => {
        if (newFiles.length) bumpProjectFilePreviews(slug);
        publishManifest(slug, saved ?? nextProject);
      });
      setSaveStatus("Saved");
    } catch (err) {
      setSaveStatus(`Save blocked: ${errMsg(err)}`, "error");
      return false;
    }
  } else {
    if (recordCheckpoint) recordLocalHistory(slug, { kind: "manifest", project: prevProject });
    for (const { file, html } of newFiles) lastKnownFrameHtml[`${slug}:${file}`] = html;
    publishManifest(slug, nextProject);
    setSaveStatus("Saved (local)");
  }
  if (recordCheckpoint) lastEditMeta = null;
  syncHistoryFlags(slug);
  return true;
}

function availableSessionSlug(name: string, fallback: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || fallback;
  let slug = base;
  let suffix = 2;
  while (projectBySlug(slug)) slug = `${base}-${suffix++}`;
  return slug;
}

export function createLocalProject(name: string): DesignProjectSummary | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (platform.os !== "web") {
    try {
      const created = nativeCreateProjectOnDisk(trimmed);
      projects.update((prev) => [created, ...prev.filter((p) => p.slug !== created.slug)]);
      selectProjectDefaults(created.slug);
      setSaveStatus("Saved");
      return created;
    } catch (err) {
      setSaveStatus(`Create blocked: ${errMsg(err)}`, "error");
      return null;
    }
  }
  const slug = availableSessionSlug(trimmed, "project");
  const summary: DesignProjectSummary = {
    slug, source: "sample",
    project: {
      name: trimmed, summary: "Created in Lane.", updated: new Date().toISOString(),
      pages: [{ id: "page-1", title: "Page 1" }],
      frames: [{
        id: "screen-1", page: "page-1", title: "Screen 1", file: "pages/screen-1.html",
        device: "ios", profile: "iphone-15", width: 393, height: 852, x: 0, y: 0, round: 1,
        flow: "Primary", order: 1, references: [], adopted: [], notes: "Initial screen.", status: "draft",
      }],
    },
  };
  projects.update((prev) => [summary, ...prev]);
  selectProjectDefaults(slug);
  setSaveStatus("Saved (local)");
  return summary;
}

export function renameProject(slug: string, nextName: string): boolean {
  const trimmed = nextName.trim();
  const entry = projectBySlug(slug);
  if (!trimmed || !entry) return false;
  if (entry.project.name === trimmed) return true;
  return commitManifestUpdate(slug, entry.project, touchProject(entry.project, { name: trimmed }), false);
}

export function setProjectArchived(slug: string, archived: boolean): boolean {
  const entry = projectBySlug(slug);
  if (!entry) return false;
  return commitManifestUpdate(slug, entry.project, touchProject(entry.project, { archived: archived ? true : undefined }), false);
}

export function duplicateProject(slug: string): DesignProjectSummary | null {
  const entry = projectBySlug(slug);
  if (!entry) return null;
  if (entry.source === "rust") {
    try {
      const nativeCopy = nativeDuplicateProjectOnDisk(slug);
      projects.update((prev) => [nativeCopy, ...prev.filter((p) => p.slug !== nativeCopy.slug)]);
      return nativeCopy;
    } catch (err) {
      setSaveStatus(`Duplicate blocked: ${errMsg(err)}`, "error");
      return null;
    }
  }
  const baseName = `${entry.project.name.trim()} Copy`;
  const nextSlug = availableSessionSlug(baseName, `${slug}-copy`);
  const copy: DesignProjectSummary = {
    slug: nextSlug, source: entry.source,
    project: touchProject(entry.project, {
      name: baseName, archived: undefined,
      pages: entry.project.pages.map((p) => ({ ...p })),
      frames: entry.project.frames.map((f) => ({ ...f, references: [...f.references], adopted: [...f.adopted] })),
    }),
  };
  for (const frame of entry.project.frames) {
    const html = lastKnownFrameHtml[`${slug}:${frame.file}`];
    if (html) lastKnownFrameHtml[`${nextSlug}:${frame.file}`] = html;
  }
  projects.update((prev) => [copy, ...prev]);
  return copy;
}

export function updateFrame(
  slug: string,
  frameId: string,
  patch: Partial<DesignFrame>,
  forceCheckpoint = false,
): boolean {
  const entry = projectBySlug(slug);
  if (!entry) return false;
  const fieldKey = `${slug}:${frameId}:${Object.keys(patch).sort().join(",")}`;
  const now = Date.now();
  const coalesce = shouldCoalesceEdit(fieldKey, now, forceCheckpoint);
  const nextProject = touchProject(entry.project, {
    frames: entry.project.frames.map((f) => (f.id === frameId ? { ...f, ...patch } : f)),
  });
  if (!commitManifestUpdate(slug, entry.project, nextProject, !coalesce)) return false;
  lastEditMeta = forceCheckpoint ? null : { key: fieldKey, ts: now };
  return true;
}

export function addFrame(
  slug: string,
  pageId: string,
  opts?: { title?: string; device?: DesignDevice; profile?: string; width?: number; height?: number },
): DesignFrame | null {
  const entry = projectBySlug(slug);
  if (!entry) return null;
  lastEditMeta = null;
  const prevProject = entry.project;
  const existingIds = new Set(prevProject.frames.map((f) => f.id));
  let n = prevProject.frames.length + 1;
  while (existingIds.has(`screen-${n}`)) n += 1;
  const id = `screen-${n}`;
  const title = opts?.title?.trim() || `Screen ${n}`;
  const device: DesignDevice = opts?.device ?? "ios";
  const defaults = DEFAULT_DEVICE_DIMS[device];
  const onPage = prevProject.frames.filter((f) => f.page === pageId);
  const frame: DesignFrame = {
    id, page: pageId, title, file: `pages/${id}.html`, device,
    profile: opts?.profile?.trim() || defaults.profile,
    width: opts?.width ?? defaults.width,
    height: opts?.height ?? defaults.height,
    x: onPage.length > 0 ? Math.max(...onPage.map((f) => f.x + f.width)) + SPATIAL_GAP : 0,
    y: onPage.length > 0 ? Math.min(...onPage.map((f) => f.y)) : 0,
    round: 1, references: [], adopted: [], notes: "", status: "draft",
  };
  const nextProject = touchProject(prevProject, { frames: [...prevProject.frames, frame] });
  const html = starterFrameHtml(title, id, frame.profile);
  if (!commitManifestUpdate(slug, prevProject, nextProject, true, [{ file: frame.file, html }])) return null;
  setActivePageId(pageId);
  setActiveFrameId(frame.id);
  return frame;
}

export function addCanvasPage(slug: string, title?: string): { id: string; title: string } | null {
  const entry = projectBySlug(slug);
  if (!entry) return null;
  lastEditMeta = null;
  const prevProject = entry.project;
  const existingIds = new Set(prevProject.pages.map((p) => p.id));
  const existingTitles = new Set(prevProject.pages.map((p) => p.title));
  let num = prevProject.pages.length + 1;
  while (existingIds.has(`page-${num}`) || existingTitles.has(`Page ${num}`)) num += 1;
  const page = { id: `page-${num}`, title: title?.trim() || `Page ${num}` };
  if (!commitManifestUpdate(slug, prevProject, touchProject(prevProject, { pages: [...prevProject.pages, page] }), true)) {
    return null;
  }
  setActivePageId(page.id);
  setActiveFrameId(null);
  return page;
}

export function renameCanvasPage(slug: string, pageId: string, title: string): void {
  const trimmed = title.trim();
  const entry = projectBySlug(slug);
  if (!trimmed || !entry || !entry.project.pages.some((p) => p.id === pageId)) return;
  const pages = entry.project.pages.map((p) => (p.id === pageId ? { ...p, title: trimmed } : p));
  commitManifestUpdate(slug, entry.project, touchProject(entry.project, { pages }), true);
}

export function deleteCanvasPage(slug: string, pageId: string): void {
  const entry = projectBySlug(slug);
  if (!entry) return;
  const prevProject = entry.project;
  if (prevProject.pages.length <= 1) return;
  const remainingPages = prevProject.pages.filter((p) => p.id !== pageId);
  if (remainingPages.length === 0) return;
  const removedFrames = prevProject.frames.filter((f) => f.page === pageId);
  const remainingFrames = prevProject.frames.filter((f) => f.page !== pageId);
  if (!commitManifestUpdate(slug, prevProject, touchProject(prevProject, { pages: remainingPages, frames: remainingFrames }), true)) {
    return;
  }
  for (const frame of removedFrames) pruneFrameLayerState(slug, frame.id);
  if (activePageId() === pageId) {
    const nextPg = remainingPages[0].id;
    setActivePageId(nextPg);
    setActiveFrameId(remainingFrames.find((f) => f.page === nextPg && !f.hidden)?.id ?? null);
  }
}

export function setFramesHidden(slug: string, frameIds: string[], hidden: boolean): void {
  const entry = projectBySlug(slug);
  if (!entry || frameIds.length === 0) return;
  const idSet = new Set(frameIds);
  const targets = entry.project.frames.filter((f) => idSet.has(f.id));
  if (targets.length === 0) return;
  const nextFrames = entry.project.frames.map((f) =>
    idSet.has(f.id) ? { ...f, hidden } : f,
  );
  lastEditMeta = null;
  if (!commitManifestUpdate(slug, entry.project, touchProject(entry.project, { frames: nextFrames }), true)) return;
  if (hidden) {
    const remainingSelected = selectedFrameIds().filter((id) => !idSet.has(id));
    if (remainingSelected.length !== selectedFrameIds().length) {
      setSelectedFrameIds(remainingSelected);
    }
    const curActive = activeFrameId();
    if (curActive && idSet.has(curActive)) {
      const page = targets.find((f) => f.id === curActive)?.page ?? targets[0]?.page;
      const fallback = nextFrames.find((f) => f.page === page && !f.hidden);
      setActiveFrameId(fallback?.id ?? null);
    }
  }
}

export function setFramesLocked(slug: string, frameIds: string[], locked: boolean): void {
  const entry = projectBySlug(slug);
  if (!entry || frameIds.length === 0) return;
  const idSet = new Set(frameIds);
  if (!entry.project.frames.some((f) => idSet.has(f.id))) return;
  const nextFrames = entry.project.frames.map((f) =>
    idSet.has(f.id) ? { ...f, locked } : f,
  );
  lastEditMeta = null;
  commitManifestUpdate(slug, entry.project, touchProject(entry.project, { frames: nextFrames }), true);
}

export function toggleFrameHidden(slug: string, frameId: string): void {
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame) return;
  setFramesHidden(slug, [frameId], !frame.hidden);
}

export function toggleFrameLocked(slug: string, frameId: string): void {
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame) return;
  setFramesLocked(slug, [frameId], !frame.locked);
}

export function deleteFrames(slug: string, frameIds: string[]): void {
  const entry = projectBySlug(slug);
  if (!entry || frameIds.length === 0) return;
  const idSet = new Set(frameIds);
  const removed = entry.project.frames.filter((f) => idSet.has(f.id));
  if (removed.length === 0) return;
  const remaining = entry.project.frames.filter((f) => !idSet.has(f.id));
  lastEditMeta = null;
  if (!commitManifestUpdate(slug, entry.project, touchProject(entry.project, { frames: remaining }), true)) return;
  for (const frame of removed) pruneFrameLayerState(slug, frame.id);
  const curSelected = selectedFrameIds();
  const kept = curSelected.filter((id) => !idSet.has(id));
  if (kept.length !== curSelected.length) {
    if (kept.length > 0) {
      setSelectedFrameIds(kept);
    } else {
      const page = removed[0]?.page ?? activePageId();
      const fallback =
        remaining.find((f) => f.page === page && !f.hidden) ??
        remaining.find((f) => f.page === activePageId() && !f.hidden) ??
        remaining[0] ?? null;
      setActiveFrameId(fallback?.id ?? null);
    }
  }
  bumpProjectFilePreviews(slug);
}

export const deleteFrame = (slug: string, frameId: string): void => deleteFrames(slug, [frameId]);

export function saveFrameHtmlCoalesced(
  slug: string,
  frameId: string,
  nextHtml: string,
  editKey = "html",
  didSave?: (revision: string) => void,
): boolean {
  const entry = projectBySlug(slug);
  const frame = entry?.project.frames.find((f) => f.id === frameId);
  if (!entry || !frame || frame.locked || isAgentBusy(slug)) return false;
  const fullKey = `${slug}:${frameId}:html:${editKey}`;
  const now = Date.now();
  const forceCheckpoint = DISCRETE_HTML_EDITS.has(editKey);
  const coalesce = shouldCoalesceEdit(fullKey, now, forceCheckpoint);
  if (entry.source === "rust") {
    try {
      const revision = nativeSaveFrameHtml(slug, frame.file, nextHtml, !coalesce);
      if (revision) didSave?.(revision);
    } catch (err) {
      setSaveStatus(`Edit blocked: ${errMsg(err)}`, "error");
      return false;
    }
  } else {
    const previous = readFrameHtmlWithFallback(slug, frame);
    if (previous !== nextHtml && !coalesce) {
      recordLocalHistory(slug, { kind: "html", file: frame.file, html: previous });
    }
    lastKnownFrameHtml[`${slug}:${frame.file}`] = nextHtml;
  }
  lastEditMeta = forceCheckpoint ? null : { key: fullKey, ts: now };
  syncHistoryFlags(slug);
  setSaveStatus("Saved");
  return true;
}

export function deletePickedElement(
  slug: string,
  frameId: string,
  selector: string,
  live?: { revision: string; didCommit: (revision: string) => void },
): boolean {
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame || frame.locked || !selector || isAgentBusy(slug)) return false;
  try {
    const revision = nativeDeleteFrameElement(slug, frame.file, selector, live?.revision);
    batch(() => {
      lastEditMeta = null;
      setPickedElement(null);
      if (live && revision) live.didCommit(revision);
      syncHistoryFlags(slug);
      bumpProjectFilePreviews(slug);
      setSaveStatus("Element deleted");
    });
    return true;
  } catch (err) {
    if (live) refreshFileRevisions(slug);
    setSaveStatus(`Delete blocked: ${errMsg(err)}`, "error");
    return false;
  }
}

function restoreLocalHistoryStep(slug: string, entry: DesignProjectSummary, redo: boolean): boolean {
  const from = redo ? localRedoStacks : localUndoStacks;
  const to = redo ? localUndoStacks : localRedoStacks;
  const step = from[slug]?.pop();
  if (!step) return false;
  const reverse = to[slug] ?? [];
  if (step.kind === "manifest") {
    reverse.push({ kind: "manifest", project: entry.project });
    publishManifest(slug, step.project);
  } else {
    const frame = entry.project.frames.find((item) => item.file === step.file);
    if (frame) reverse.push({ kind: "html", file: step.file, html: readFrameHtmlWithFallback(slug, frame) });
    lastKnownFrameHtml[`${slug}:${step.file}`] = step.html;
  }
  to[slug] = reverse;
  return true;
}

function applyRestoredSelection(slug: string, project: DesignProject): void {
  publishManifest(slug, project);
  if (!project.pages.some((p) => p.id === activePageId())) setActivePageId(project.pages[0]?.id ?? "page-1");
  if (!project.frames.some((f) => f.id === activeFrameId())) {
    setActiveFrameId(project.frames.find((f) => f.page === activePageId() && !f.hidden)?.id ?? null);
  }
}

function syncDiskRestoreCaches(slug: string, prevFrameCount: number, nextFrameCount: number, hasTurnId: boolean): void {
  const fileDiff = refreshFileRevisionsDiff(slug);
  if (fileDiff === "failed") bumpPreviewRevision();
  const nonManifestChanged = fileDiff === "changed" || hasTurnId;
  if (nonManifestChanged || nextFrameCount === 0) invalidateStudioCaches(slug);
  if (nonManifestChanged || nextFrameCount !== prevFrameCount || racesForProject(slug).length > 0) refreshRacesForProject(slug);
  try {
    const rev = nativeProjectRevision(slug);
    if (rev) lastRevisions[slug] = rev;
  } catch {}
  syncHistoryFlags(slug);
}

function restoreProjectHistory(slug: string, redo: boolean, turnId?: string): boolean {
  const entry = projectBySlug(slug);
  if (!entry || isAgentBusy(slug)) return false;
  lastEditMeta = null;
  const fromDisk = entry.source === "rust" || Boolean(turnId);
  const prevFrameCount = entry.project.frames.length;
  let restoredProject: DesignProject | null = null;
  if (fromDisk) {
    try {
      restoredProject = nativeRestoreProject(slug, redo, turnId);
      if (!restoredProject) return false;
    } catch (err) {
      setSaveStatus(errMsg(err), "error");
      return false;
    }
  } else if (!restoreLocalHistoryStep(slug, entry, redo)) {
    return false;
  }
  batch(() => {
    if (restoredProject) applyRestoredSelection(slug, restoredProject);
    setPickedElement(null);
    if (fromDisk) {
      syncDiskRestoreCaches(slug, prevFrameCount, restoredProject?.frames.length ?? prevFrameCount, Boolean(turnId));
    } else {
      refreshRacesForProject(slug);
      syncHistoryFlags(slug);
      bumpProjectFilePreviews(slug);
    }
    setSaveStatus(redo ? "Redone" : "Undone");
  });
  return true;
}

export const undoProject = (slug: string, turnId?: string): boolean => restoreProjectHistory(slug, false, turnId);
export const redoProject = (slug: string, turnId?: string): boolean => restoreProjectHistory(slug, true, turnId);
export const setFrameStatus = (slug: string, frameId: string, status: FrameStatus): void => {
  updateFrame(slug, frameId, { status });
};

export function resolveFlowTarget(frames: DesignFrame[], current: DesignFrame, rawTarget: string): DesignFrame | null {
  const target = rawTarget.trim();
  if (!target) return null;
  const visible = frames.filter((f) => !f.hidden);
  const flowName = current.flow?.trim();
  if (target === "next" || target === "prev") {
    const seq = visible
      .filter((f) => f.page === current.page && (!flowName || f.flow?.trim() === flowName))
      .sort((a, b) =>
        (flowName ? (a.order ?? Infinity) - (b.order ?? Infinity) : 0) || a.x - b.x || a.y - b.y,
      );
    const idx = seq.findIndex((f) => f.id === current.id);
    if (idx < 0 || seq.length < 2) return null;
    return seq[(idx + (target === "next" ? 1 : -1) + seq.length) % seq.length] ?? null;
  }
  const normalized = target.replace(/^\.\//, "").replace(/^\.\.\//, "");
  return visible.find((f) =>
    f.id === target || f.file === target || f.file === normalized || f.file.endsWith(`/${normalized}`),
  ) ?? null;
}

// Theme changes are applied to mounted documents in place. Only a new address
// needs the current theme for its first paint.
function themedPreview(address: string, previous?: string | null): string {
  const prefix = address + (address.includes("?") ? "&theme=" : "?theme=");
  return previous?.startsWith(prefix) ? previous : prefix + untracked(() => colorScheme());
}

export function framePreviewUrl(slug: string, file: string, previous?: string | null): string | null {
  const origin = loopbackOrigin();
  if (!origin) return null;
  const revision = fileRevisionsByProject()[slug]?.[file];
  const version = revision ? `v=${encodeURIComponent(revision)}` : `rev=${currentPreviewRevision()}`;
  return themedPreview(`${origin}/design-files/${encodeURIComponent(slug)}/${file}?${version}&picker=2`, previous);
}

export function raceCandidatePreviewUrlForOrigin(
  origin: string, slug: string, raceId: string, candidateId: string,
  file: string, previous?: string | null, version?: string | null,
): string {
  const base = `${origin}/design-race/${encodeURIComponent(slug)}/${encodeURIComponent(raceId)}/${encodeURIComponent(candidateId)}/${file}`;
  return themedPreview(version ? `${base}?v=${encodeURIComponent(version)}` : base, previous);
}

export function raceCandidatePreviewUrl(
  slug: string, raceId: string, candidateId: string, file: string, previous?: string | null, version?: string | null,
): string | null {
  const origin = loopbackOrigin();
  return origin ? raceCandidatePreviewUrlForOrigin(origin, slug, raceId, candidateId, file, previous, version) : null;
}

// Bind the initial preview to the saved frame object. Undo can reuse its ID.
export const copiedFramePresentations = new WeakMap<DesignFrame, {
  source: DesignFrame;
  sourceRevision: string | null;
  revision: string | null;
  presented: Signal<boolean>;
}>();

export const hasFrameClipboard = () => canvasClipboard()?.kind === "frames";
export const localFrameHtml = (slug: string, frame: DesignFrame, _theme?: "light" | "dark"): string =>
  lastKnownFrameHtml[`${slug}:${frame.file}`] ?? starterFrameHtml(frame.title, frame.id, frame.profile);

function readFrameHtmlWithFallback(slug: string, frame: DesignFrame): string {
  const source = projectBySlug(slug)?.source;
  if (source === "sample") return localFrameHtml(slug, frame, colorScheme());
  if (source === "rust") {
    try { return nativeLoadFrameHtml(slug, frame.file) ?? starterFrameHtml(frame.title, frame.id, frame.profile); } catch {}
  }
  return lastKnownFrameHtml[`${slug}:${frame.file}`] ?? starterFrameHtml(frame.title, frame.id, frame.profile);
}

function readClipboardFrame(slug: string, frame: DesignFrame): ClipboardFrameItem {
  return { frame: { ...frame }, html: readFrameHtmlWithFallback(slug, frame), revision: fileRevisionsByProject()[slug]?.[frame.file] ?? null };
}

function commitFrameCopies(
  slug: string,
  sourceSlug: string,
  project: DesignProject,
  copies: { copy: DesignFrame; item: ClipboardFrameItem }[],
): boolean {
  const next = touchProject(project, { frames: [...project.frames, ...copies.map(({ copy }) => copy)] });
  const files = copies.map(({ copy, item }) => ({ file: copy.file, html: item.html }));
  return batch(() => {
    if (!commitManifestUpdate(slug, project, next, true, files)) return false;
    const sources = new Map(copies.map(({ copy, item }) => [copy.id, item]));
    const revisions = fileRevisionsByProject()[slug] ?? {};
    for (const saved of projectBySlug(slug)?.project.frames ?? []) {
      const source = sources.get(saved.id);
      if (!source) continue;
      const sameSource = sourceSlug === slug && revisions[source.frame.file] === source.revision;
      const targetRev = revisions[saved.file] ?? null;
      if (sameSource && source.revision && targetRev && saved.width === source.frame.width && saved.height === source.frame.height) {
        cloneFrameSnapshots(sourceSlug, source.frame.id, source.revision, slug, saved.id, targetRev, saved.width, saved.height);
      }
      copiedFramePresentations.set(saved, {
        source: source.frame, sourceRevision: sameSource ? source.revision : null,
        revision: targetRev, presented: signal(false),
      });
    }
    return true;
  });
}

export function copyFramesToClipboard(slug: string, frameIds: string[]): number {
  const entry = projectBySlug(slug);
  if (!entry || frameIds.length === 0) return 0;
  const idSet = new Set(frameIds);
  const items = entry.project.frames.filter((f) => idSet.has(f.id)).map((f) => readClipboardFrame(slug, f));
  if (items.length === 0) return 0;
  canvasClipboard.set({ kind: "frames", sourceSlug: slug, items });
  setSaveStatus(items.length === 1 ? `Copied ${items[0].frame.title}` : `Copied ${items.length} frames`);
  return items.length;
}

export function cutFramesToClipboard(slug: string, frameIds: string[]): number {
  if (isAgentBusy(slug)) return 0;
  const count = copyFramesToClipboard(slug, frameIds);
  if (count > 0) deleteFrames(slug, frameIds);
  return count;
}

const PASTE_GAP_X = 64;
const PASTE_GAP_Y = 80;
const PASTE_CLEARANCE = 16;

function boxesBounds(items: readonly FrameBox[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of items) {
    if (item.x < minX) minX = item.x;
    if (item.y < minY) minY = item.y;
    if (item.x + item.width > maxX) maxX = item.x + item.width;
    if (item.y + item.height > maxY) maxY = item.y + item.height;
  }
  return { minX, minY, maxX, maxY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

function findFirstOverlap(items: readonly FrameBox[], existing: readonly FrameBox[], dx: number, dy: number): FrameBox | null {
  for (const item of items) {
    const shifted = { x: item.x + dx, y: item.y + dy, width: item.width, height: item.height };
    const hit = existing.find((e) => rectsOverlap(shifted, e, PASTE_CLEARANCE));
    if (hit) return hit;
  }
  return null;
}

function isCursorInEmptySpace(cursor: { x: number; y: number } | null | undefined, existing: readonly FrameBox[]): cursor is { x: number; y: number } {
  if (!cursor || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return false;
  return !existing.some(
    (f) => cursor.x >= f.x - PASTE_CLEARANCE && cursor.x <= f.x + f.width + PASTE_CLEARANCE &&
      cursor.y >= f.y - 56 && cursor.y <= f.y + f.height + PASTE_CLEARANCE,
  );
}

export function computePasteOrigin(
  items: readonly FrameBox[],
  existingFrames: readonly FrameBox[],
  cursorDoc?: { x: number; y: number } | null,
): { x: number; y: number } {
  if (items.length === 0) return { x: 0, y: 0 };
  const b = boxesBounds(items);
  const firstHit = (ox: number, oy: number) => findFirstOverlap(items, existingFrames, ox - b.minX, oy - b.minY);
  const stepDir = (dir: StepDir, startX: number, startY: number) => {
    let x = Math.round(startX), y = Math.round(startY);
    for (let i = 0; i < 64; i++) {
      const hit = firstHit(x, y);
      if (!hit) return { x, y };
      if (dir === "right") x = Math.max(x + PASTE_GAP_X, Math.round(hit.x + hit.width + PASTE_GAP_X));
      else if (dir === "left") x = Math.min(x - PASTE_GAP_X, Math.round(hit.x - b.width - PASTE_GAP_X));
      else if (dir === "down") y = Math.max(y + PASTE_GAP_Y, Math.round(hit.y + hit.height + PASTE_GAP_Y));
      else y = Math.min(y - PASTE_GAP_Y, Math.round(hit.y - b.height - PASTE_GAP_Y));
    }
    return { x, y };
  };

  if (isCursorInEmptySpace(cursorDoc, existingFrames)) {
    const cx = Math.round(cursorDoc.x - b.width / 2), cy = Math.round(cursorDoc.y - b.height / 2);
    if (!firstHit(cx, cy)) return { x: cx, y: cy };
    const tlx = Math.round(cursorDoc.x), tly = Math.round(cursorDoc.y);
    if (!firstHit(tlx, tly)) return { x: tlx, y: tly };
    const candidates = [
      stepDir("down", cx, cy), stepDir("down", tlx, tly),
      stepDir("right", cx, cy), stepDir("up", cx, cy), stepDir("left", cx, cy),
    ];
    let best = candidates[0], bestDist = Infinity;
    for (const c of candidates) {
      const dist = Math.hypot(c.x + b.width / 2 - cursorDoc.x, c.y + b.height / 2 - cursorDoc.y);
      if (dist < bestDist) { bestDist = dist; best = c; }
    }
    return best;
  }

  const preferBelow = items.length > 1 && b.width > b.height * 1.4;
  const immediateX = preferBelow ? Math.round(b.minX) : Math.round(b.maxX + PASTE_GAP_X);
  const immediateY = preferBelow ? Math.round(b.maxY + PASTE_GAP_Y) : Math.round(b.minY);
  if (!firstHit(immediateX, immediateY)) return { x: immediateX, y: immediateY };

  const srcCx = b.minX + b.width / 2;
  const srcCy = b.minY + b.height / 2;
  const candidates = [
    stepDir("right", b.maxX + PASTE_GAP_X, b.minY),
    stepDir("left", b.minX - b.width - PASTE_GAP_X, b.minY),
    stepDir("down", b.minX, b.maxY + PASTE_GAP_Y),
    stepDir("up", b.minX, b.minY - b.height - PASTE_GAP_Y),
  ];
  let best = candidates[0], bestDist = Infinity;
  for (const c of candidates) {
    const dist = Math.hypot(c.x + b.width / 2 - srcCx, c.y + b.height / 2 - srcCy);
    if (dist < bestDist) { bestDist = dist; best = c; }
  }
  return best;
}

function nextCopyId(baseId: string, existingIds: Set<string>): string {
  let suffix = 1;
  let id = `${baseId}-copy`;
  while (existingIds.has(id)) id = `${baseId}-copy-${++suffix}`;
  existingIds.add(id);
  return id;
}

function cloneFramesWithLayout(
  slug: string,
  sourceSlug: string,
  items: readonly ClipboardFrameItem[],
  page: string,
  cursorDoc?: { x: number; y: number } | null,
): DesignFrame[] {
  const entry = projectBySlug(slug);
  if (!entry || items.length === 0) return [];
  lastEditMeta = null;
  const existingIds = new Set(entry.project.frames.map((f) => f.id));
  const visibleOnPage = entry.project.frames.filter((f) => f.page === page && !f.hidden);
  const srcFrames = items.map((item) => item.frame);
  const bounds = boxesBounds(srcFrames);
  const origin = computePasteOrigin(srcFrames, visibleOnPage, cursorDoc);
  const dx = origin.x - bounds.minX, dy = origin.y - bounds.minY;

  const copies = items.map((item) => {
    const id = nextCopyId(item.frame.id, existingIds);
    const copy: DesignFrame = {
      ...item.frame, id, page, title: `${item.frame.title} copy`, file: `pages/${id}.html`,
      x: Math.round(item.frame.x + dx), y: Math.round(item.frame.y + dy),
      status: "draft", locked: false, hidden: false,
    };
    return { copy, item };
  });
  return commitFrameCopies(slug, sourceSlug, entry.project, copies) ? copies.map(({ copy }) => copy) : [];
}

export function duplicateFrames(slug: string, frameIds: string[]): DesignFrame[] {
  const entry = projectBySlug(slug);
  if (!entry || frameIds.length === 0) return [];
  const idSet = new Set(frameIds);
  const sources = entry.project.frames.filter((f) => idSet.has(f.id));
  if (sources.length === 0) return [];
  const page = sources[0].page;
  const items = sources.filter((f) => f.page === page).map((f) => readClipboardFrame(slug, f));
  const created = cloneFramesWithLayout(slug, slug, items, page);
  if (created.length === 0) return [];
  if (created.length === 1) setActiveFrameId(created[0].id);
  else setSelectedFrameIds(created.map((f) => f.id));
  return created;
}

export function duplicateFrame(slug: string, frameId: string): DesignFrame | null {
  return duplicateFrames(slug, [frameId])[0] ?? null;
}

export function pasteFramesFromClipboard(
  slug: string,
  targetPageId?: string,
  cursorDoc?: { x: number; y: number } | null,
): DesignFrame[] {
  const clipboard = canvasClipboard();
  if (clipboard?.kind !== "frames" || clipboard.items.length === 0) return [];
  let created: DesignFrame[] = [];
  batch(() => {
    created = cloneFramesWithLayout(slug, clipboard.sourceSlug, clipboard.items, targetPageId ?? activePageId(), cursorDoc);
    if (created.length === 0) return;
    setSelectedFrameIds(created.map((f) => f.id));
    setSaveStatus(created.length === 1 ? `Pasted ${created[0].title}` : `Pasted ${created.length} frames`);
  });
  return created;
}

export function moveFramesByDelta(slug: string, frameIds: string[], dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  const entry = projectBySlug(slug);
  if (!entry || frameIds.length === 0) return;
  const idSet = new Set(frameIds);
  let changed = false;
  const frames = entry.project.frames.map((f) => {
    if (!idSet.has(f.id) || f.locked) return f;
    changed = true;
    return { ...f, x: Math.round(f.x + dx), y: Math.round(f.y + dy) };
  });
  if (changed) commitManifestUpdate(slug, entry.project, touchProject(entry.project, { frames }), true);
}

export type HtmlExport = { ok: true; path: string; warnings: string[] } | { ok: false; error: string };
export type PngExport = { ok: true; path: string } | { ok: false; error: string };

export function exportFramesToHtml(slug: string, frameIds: string[], start: string, destPath?: string): HtmlExport {
  try {
    const output = nativeExportHtml(slug, frameIds, start, destPath);
    const message = output.warnings.length
      ? `Exported HTML · ${output.warnings.length} unresolved references`
      : `Exported HTML to ${output.path}`;
    setSaveStatus(message, output.warnings.length ? "info" : "success");
    return { ok: true, ...output };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`HTML export failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export const exportFrameToHtml = (slug: string, frameId: string, destPath?: string): HtmlExport =>
  exportFramesToHtml(slug, [frameId], frameId, destPath);

export function exportWorkspaceHtml(slug: string, entireProject = false, destPath?: string): HtmlExport | null {
  const visible = projectBySlug(slug)?.project.frames.filter((f) => !f.hidden) ?? [];
  const selected = selectedFrameIds();
  const current = activeFrameId();
  const frames = entireProject
    ? visible
    : visible.filter((f) => (selected.length > 0 ? selected.includes(f.id) : f.id === current));
  const start = frames.find((f) => f.id === current) ?? frames[0];
  if (!start) return null;
  const trimmed = destPath?.trim();
  return exportFramesToHtml(slug, frames.map((f) => f.id), start.id, trimmed || undefined);
}

export async function exportFrameToPng(slug: string, frameId: string, destPath?: string): Promise<PngExport> {
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame) return { ok: false, error: "Frame not found" };
  try {
    const path = await nativeExportFramePng(slug, frame.file, frame.width, frame.height, destPath);
    setSaveStatus(`Exported PNG to ${path}`, "success");
    return { ok: true, path };
  } catch (err) {
    setSaveStatus("PNG export failed", "error");
    return { ok: false, error: errMsg(err) };
  }
}
