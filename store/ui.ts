import { batch, signal, type Signal } from "nsh";
import type { CanvasTool, DesignFrame, InspectorTab, LayerNode, PickedElement } from "../types";

export const MIN_ZOOM = 0.01;
export const MAX_ZOOM = 64.0;
const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));

export type NonEmpty<T> = readonly [T, ...T[]];
export type PreviewTransition = "push" | "pop" | "sheet" | "fade" | "zoom";

export type CanvasSelection =
  | { kind: "none" }
  | { kind: "frames"; frameIds: NonEmpty<string> }
  | { kind: "resolving"; frameId: string; revision: number }
  | { kind: "elements"; frameId: string; items: NonEmpty<PickedElement>; domEditing: boolean };

export type PendingCommentPinTarget =
  | { kind: "frame"; frameId: string; pageId: string; nx: number; ny: number }
  | { kind: "canvas"; pageId: string; x: number; y: number };

export interface PendingCommentPin { frameId: string | null; pageId: string; x: number; y: number; }
export interface PreviewRaceCandidate { raceId: string; candidateId: string; label: string; }
export interface PreviewTransitionRequest { fromId: string | null; toId: string; transition: PreviewTransition; seq: number; }
export interface PreviewFrameStateInfo { states: string[]; activeState: string; }
export interface WorkspaceToast { id: number; message: string; tone: "info" | "success" | "error"; }
export interface ReferencePreviewPayload {
  id: string; title: string; src: string; app?: string; platform?: string;
  onPinToCanvas?: () => void; onAttachPrompt?: () => void;
}

type PlayMode = {
  tool: "play"; raceCandidate: PreviewRaceCandidate | null;
  history: readonly string[]; transition: PreviewTransitionRequest | null;
};
export type CanvasMode =
  | { tool: "select" }
  | { tool: "hand" }
  | { tool: "comment"; pendingPin: PendingCommentPinTarget | null }
  | PlayMode;

export type WorkspaceOverlay =
  | { kind: "none" } | { kind: "palette" } | { kind: "race" } | { kind: "compare"; refId: string | null };

export type WorkspaceDialogRequest =
  | { kind: "import"; tab?: "figma" | "paste" | "files"; seq: number }
  | { kind: "export"; format?: "html" | "figma-svg" | "react-tailwind" | "swiftui" | "tokens" | "png"; seq: number };

export type SettingsTab =
  | "general"
  | "agents"
  | "mcp"
  | "ai-assets"
  | "storage"
  | "shortcuts"
  | "updates";

const SETTINGS_TABS: readonly SettingsTab[] = [
  "general",
  "agents",
  "mcp",
  "ai-assets",
  "storage",
  "shortcuts",
  "updates",
];

function isSettingsTab(value: unknown): value is SettingsTab {
  return typeof value === "string" && SETTINGS_TABS.some((tab) => tab === value);
}

export const INSPECTOR_SHORTCUTS = [
  { tab: "inspect", label: "Properties", shortcut: "mod+1", keywords: ["frames", "layers", "canvas"] },
  { tab: "theme", label: "Theme", shortcut: "mod+2", keywords: ["color", "tokens", "oklch"] },
] as const;

export function normalizePreviewTransition(value: unknown, fallback: PreviewTransition = "push"): PreviewTransition {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  switch (s) {
    case "push":
    case "pop":
    case "sheet":
    case "fade":
    case "zoom":
      return s;
    default:
      return fallback;
  }
}

interface FrameLayerExpansion { expanded?: Record<string, boolean>; collapsed?: boolean; }

const currentProjectSlug = signal<string | null>(null);
const selectedPageId = signal("page-1");
const selectionSignal = signal<CanvasSelection>({ kind: "none" });
// A workspace can keep its WebViews across a hot reload of the host UI.
const selectionRevision = signal(Date.now() * 1000);
const uiInputFocusedSignal = signal(false);

const layerNodesMap = new Map<string, Signal<LayerNode[]>>();
const layerExpansionMap = new Map<string, Signal<FrameLayerExpansion>>();
const previewStatesMap = new Map<string, Signal<PreviewFrameStateInfo | null>>();

const inspectorTab = signal<InspectorTab>("inspect");
const canvasModeSignal = signal<CanvasMode>({ tool: "select" });
const spaceHeldSignal = signal(false);
let nextPreviewTransitionSeq = 1;
const themePreviewMode = signal<"light" | "dark">("light");
const canvasZoomSignal = signal(0.42);
const showRightInspector = signal(true);
const leftSidebarWidthSignal = signal(480);
const rightInspectorWidthSignal = signal(284);
const showChatDrawer = signal(true);
const overlaySignal = signal<WorkspaceOverlay>({ kind: "none" });
const workspaceDialogRequestSignal = signal<WorkspaceDialogRequest | null>(null);
let nextWorkspaceDialogSeq = 1;
const showSettingsDialog = signal(false);
const settingsTabSignal = signal<SettingsTab>("general");
const selectedCommentIdSignal = signal<string | null>(null);
const pendingComposerInsertSignal = signal<string | null>(null);
const referencePreviewSignal = signal<ReferencePreviewPayload | null>(null);
// Frameless artboards by default (DESIGN_RULES.md); device bezels are opt-in.
const showDeviceChrome = signal(false);
const saveStatus = signal("Saved");
const previewRevision = signal(1);
const workspaceToast = signal<WorkspaceToast | null>(null);
let nextToastId = 1;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function selectionFrameId(sel: CanvasSelection): string | null {
  if (sel.kind === "frames") return sel.frameIds[0];
  return sel.kind === "none" ? null : sel.frameId || null;
}

const bumpRev = (): number => {
  const next = selectionRevision() + 1;
  selectionRevision.set(next);
  return next;
};

export const activeProjectSlug = () => currentProjectSlug();
export const setActiveProjectSlug = (slug: string | null) => currentProjectSlug.set(slug);
export const activePageId = () => selectedPageId();
export const setActivePageId = (id: string) => selectedPageId.set(id);
export const canvasSelection = () => selectionSignal();
export const canvasSelectionRevision = () => selectionRevision();
export const activeFrameId = () => selectionFrameId(selectionSignal());
export const selectedFrameIds = (): string[] => {
  const sel = selectionSignal();
  if (sel.kind === "frames") return [...sel.frameIds];
  const fid = selectionFrameId(sel);
  return fid ? [fid] : [];
};

export const setActiveFrameId = (id: string | null) =>
  batch(() => { selectionSignal.set(id ? { kind: "frames", frameIds: [id] } : { kind: "none" }); bumpRev(); });

export function beginLayerSelection(id: string): number {
  let rev = 0;
  batch(() => { rev = bumpRev(); selectionSignal.set({ kind: "resolving", frameId: id, revision: rev }); });
  return rev;
}

export function setSelectedFrameIds(ids: string[]): void {
  const [first, ...rest] = Array.from(new Set(ids));
  const cur = selectionSignal();
  if (first && rest.length === 0 && selectionFrameId(cur) === first) {
    if (cur.kind === "frames" && cur.frameIds.length > 1) selectionSignal.set({ kind: "frames", frameIds: [first] });
    return;
  }
  batch(() => { selectionSignal.set(first ? { kind: "frames", frameIds: [first, ...rest] } : { kind: "none" }); bumpRev(); });
}

export const toggleFrameInSelection = (id: string) => {
  const cur = selectedFrameIds();
  setSelectedFrameIds(cur.includes(id) ? cur.filter((fid) => fid !== id) : [...cur, id]);
};

export const pickedElements = (): PickedElement[] => {
  const sel = selectionSignal();
  return sel.kind === "elements" ? [...sel.items] : [];
};
export const currentPickedElement = (): PickedElement | null => pickedElements()[0] ?? null;
export const isResolvingLayerSelection = () => selectionSignal().kind === "resolving";
export const hasSelectedLayer = (frameId: string): boolean => {
  const sel = selectionSignal();
  return (sel.kind === "resolving" || sel.kind === "elements") && sel.frameId === frameId;
};

export function setPickedElements(els: PickedElement[], bumpRevision = true): void {
  const bySel = new Map<string, PickedElement>();
  for (const el of els) {
    if (el?.selector && !bySel.has(el.selector)) bySel.set(el.selector, el);
  }
  const cur = selectionSignal();
  const [first, ...rest] = bySel.values();
  if (first) {
    const fid = selectionFrameId(cur) ?? "";
    const domEditing = cur.kind === "elements" && cur.frameId === fid && cur.domEditing;
    selectionSignal.set({ kind: "elements", frameId: fid, items: [first, ...rest], domEditing });
    return;
  }
  batch(() => {
    if (cur.kind === "resolving" || cur.kind === "elements") {
      selectionSignal.set(cur.frameId ? { kind: "frames", frameIds: [cur.frameId] } : { kind: "none" });
    }
    if (bumpRevision) bumpRev();
  });
}

export const setPickedElement = (el: PickedElement | null) => setPickedElements(el ? [el] : []);
export function updatePickedElementStyles(patch: Record<string, string>): void {
  const items = pickedElements();
  if (items.length > 0) setPickedElements(items.map((item) => ({ ...item, styles: { ...item.styles, ...patch } })));
}

export const isDomInlineEditing = (): boolean => {
  const sel = selectionSignal();
  return sel.kind === "elements" && sel.domEditing;
};
export const setDomInlineEditing = (active: boolean) =>
  selectionSignal.update((sel) => (sel.kind === "elements" && sel.domEditing !== active ? { ...sel, domEditing: active } : sel));
export const setUiInputFocused = (focused: boolean) => uiInputFocusedSignal.set(focused);
export const isInlineEditing = () => isDomInlineEditing() || uiInputFocusedSignal();
export const setInlineEditing = (editing: boolean) =>
  batch(() => { uiInputFocusedSignal.set(editing); if (!editing) setDomInlineEditing(false); });

function frameCell<T>(map: Map<string, Signal<T>>, slug: string, frameId: string, init: () => NoInfer<T>): Signal<T> {
  const key = `${slug}\0${frameId}`;
  let cell = map.get(key);
  if (!cell) { cell = signal<T>(init()); map.set(key, cell); }
  return cell;
}
const frameNodes = (s: string, f: string) => frameCell(layerNodesMap, s, f, () => []);
const frameExp = (s: string, f: string) => frameCell(layerExpansionMap, s, f, () => ({}));
const frameStates = (s: string, f: string) => frameCell(previewStatesMap, s, f, () => null);

export const layersForFrame = (slug: string, frameId: string): LayerNode[] => frameNodes(slug, frameId)();
export const expandedLayersForFrame = (slug: string, frameId: string) => frameExp(slug, frameId)().expanded;
export const isLayerExpanded = (slug: string, frameId: string, selector: string) =>
  frameExp(slug, frameId)().expanded?.[selector] === true;

export function setFrameLayers(slug: string, frameId: string, layers: LayerNode[]): void {
  batch(() => {
    frameNodes(slug, frameId).set(layers);
    frameExp(slug, frameId).update((state) => {
      if (state.expanded) return state;
      const expanded: Record<string, boolean> = {};
      for (const n of layers) if (n.depth < 2 && (n.hasChildren || n.childCount > 0)) expanded[n.selector] = true;
      return { ...state, expanded };
    });
  });
}

export const toggleLayerExpanded = (slug: string, frameId: string, selector: string) =>
  frameExp(slug, frameId).update((s) => ({ ...s, expanded: { ...s.expanded, [selector]: s.expanded?.[selector] !== true } }));

export function isFrameTreeExpanded(slug: string, frameId: string, defaultCollapsed = false): boolean {
  const collapsed = frameExp(slug, frameId)().collapsed;
  if (collapsed !== undefined) return !collapsed;
  return activeFrameId() === frameId || (!defaultCollapsed && frameNodes(slug, frameId)().length <= 40);
}

export const toggleFrameTreeExpanded = (slug: string, frameId: string, defaultCollapsed = false) => {
  const expanded = isFrameTreeExpanded(slug, frameId, defaultCollapsed);
  frameExp(slug, frameId).update((s) => ({ ...s, collapsed: expanded }));
};

export function pruneFrameLayerState(slug: string, frameId: string): void {
  const key = `${slug}\0${frameId}`;
  layerNodesMap.delete(key);
  layerExpansionMap.delete(key);
  previewStatesMap.delete(key);
}

export const previewFrameStates = (slug: string, frameId: string) => frameStates(slug, frameId)();
export function setPreviewFrameStates(slug: string, frameId: string, states: readonly string[], activeState: string): void {
  const cleaned = Array.from(new Set(states.map((s) => s.trim()).filter(Boolean)));
  const active = activeState.trim() || cleaned[0] || "";
  frameStates(slug, frameId).update((prev) => {
    if (cleaned.length === 0) return null;
    const same = prev?.activeState === active && prev.states.length === cleaned.length && prev.states.every((s, i) => s === cleaned[i]);
    return same ? prev : { states: cleaned, activeState: active };
  });
}

export const activeInspectorTab = () => inspectorTab();
export const setInspectorTab = (tab: InspectorTab) => batch(() => { inspectorTab.set(tab); showRightInspector.set(true); });
export const canvasMode = () => canvasModeSignal();
export const currentCanvasTool = (): CanvasTool => canvasModeSignal().tool;
export const isSpaceHeld = () => spaceHeldSignal();
export const setSpaceHeld = (held: boolean) => spaceHeldSignal.set(held);
export const currentThemePreviewMode = () => themePreviewMode();
export const setThemePreviewMode = (mode: "light" | "dark") => themePreviewMode.set(mode);

const playMode = (): PlayMode | null => { const m = canvasModeSignal(); return m.tool === "play" ? m : null; };
const updatePlay = (fn: (m: PlayMode) => PlayMode) => canvasModeSignal.update((m) => (m.tool === "play" ? fn(m) : m));

export const activePreviewRaceCandidate = () => playMode()?.raceCandidate ?? null;
export const canPreviewGoBack = () => (playMode()?.history.length ?? 0) > 0;
export const pendingPreviewTransition = () => playMode()?.transition ?? null;
export const pushPreviewHistory = (frameId: string) => updatePlay((m) => ({ ...m, history: [...m.history.slice(-20), frameId] }));
export const clearPreviewTransition = () => updatePlay((m) => (m.transition ? { ...m, transition: null } : m));
export const clearPreviewHistory = () => updatePlay((m) => ({ ...m, history: [], transition: null }));

export function selectPreviewFrame(frame: Pick<DesignFrame, "id" | "page">, transition?: PreviewTransition): void {
  const fromId = activeFrameId();
  batch(() => {
    updatePlay((m) => {
      if (transition && fromId && fromId !== frame.id) {
        return { ...m, transition: { fromId, toId: frame.id, transition, seq: nextPreviewTransitionSeq++ } };
      }
      return !transition && m.transition ? { ...m, transition: null } : m;
    });
    setActivePageId(frame.page);
    setActiveFrameId(frame.id);
  });
}

export function goBackInPreview(frames: readonly DesignFrame[], transition: PreviewTransition = "pop"): void {
  const mode = playMode();
  if (!mode) return;
  for (let i = mode.history.length - 1; i >= 0; i--) {
    const frame = frames.find((item) => item.id === mode.history[i] && !item.hidden);
    if (frame) {
      batch(() => { canvasModeSignal.set({ ...mode, history: mode.history.slice(0, i) }); selectPreviewFrame(frame, transition); });
      return;
    }
  }
  clearPreviewHistory();
}

export const playRaceCandidate = (candidate: PreviewRaceCandidate) =>
  batch(() => {
    canvasModeSignal.set({ tool: "play", raceCandidate: candidate, history: [], transition: null });
    overlaySignal.set({ kind: "none" });
  });

export function setCanvasTool(tool: CanvasTool): void {
  batch(() => {
    if (tool === "play") {
      canvasModeSignal.set({ tool: "play", raceCandidate: null, history: [], transition: null });
      overlaySignal.set({ kind: "none" });
    } else if (tool === "comment") {
      if (canvasModeSignal().tool !== "comment") canvasModeSignal.set({ tool: "comment", pendingPin: null });
    } else {
      canvasModeSignal.set({ tool });
    }
  });
}

export function pendingCommentPin(): PendingCommentPin | null {
  const mode = canvasModeSignal();
  if (mode.tool !== "comment" || !mode.pendingPin) return null;
  const p = mode.pendingPin;
  return p.kind === "frame" ? { frameId: p.frameId, pageId: p.pageId, x: p.nx, y: p.ny } : { frameId: null, pageId: p.pageId, x: p.x, y: p.y };
}

function toPinTarget(pin: PendingCommentPin | PendingCommentPinTarget): PendingCommentPinTarget {
  if ("kind" in pin) return pin;
  return pin.frameId !== null
    ? { kind: "frame", frameId: pin.frameId, pageId: pin.pageId, nx: pin.x, ny: pin.y }
    : { kind: "canvas", pageId: pin.pageId, x: pin.x, y: pin.y };
}

export function setPendingCommentPin(pin: PendingCommentPin | PendingCommentPinTarget | null): void {
  if (!pin) canvasModeSignal.update((m) => (m.tool === "comment" ? { tool: "comment", pendingPin: null } : m));
  else canvasModeSignal.set({ tool: "comment", pendingPin: toPinTarget(pin) });
}

export const currentZoom = () => Math.round(canvasZoomSignal() * 100);
export const syncZoomFromScroll = (scale: number) => { if (Number.isFinite(scale) && scale > 0) canvasZoomSignal.set(clampZoom(scale)); };
export function steppedZoom(cur: number, deltaPercent: number): number {
  let next = cur + deltaPercent / 100;
  if (cur <= 0.15 && deltaPercent < 0) next = cur * 0.7;
  else if (cur < 0.1 && deltaPercent > 0) next = cur * 1.4;
  else if (cur >= 2.0 && deltaPercent > 0) next = Math.round(cur * 1.25 * 100) / 100;
  else if (cur > 2.0 && deltaPercent < 0) next = Math.max(2.0, Math.round((cur / 1.25) * 100) / 100);
  return clampZoom(next);
}
export function stepZoom(deltaPercent: number): number {
  const clamped = steppedZoom(canvasZoomSignal(), deltaPercent);
  canvasZoomSignal.set(clamped);
  return clamped;
}

const setClamped = (s: Signal<number>, w: number, min: number, max: number) => {
  if (Number.isFinite(w)) s.set(Math.max(min, Math.min(max, Math.round(w))));
};
export const isChatDrawerOpen = () => showChatDrawer();
export const isLeftSidebarOpen = isChatDrawerOpen;
export const openChatDrawer = () => showChatDrawer.set(true);
export const closeChatDrawer = () => showChatDrawer.set(false);
export function toggleChatDrawer(): void {
  const next = !showChatDrawer();
  batch(() => {
    showChatDrawer.set(next);
    if (next && overlaySignal().kind !== "race") overlaySignal.set({ kind: "none" });
  });
}
export const toggleLeftSidebar = toggleChatDrawer;
export const isRightInspectorOpen = () => showRightInspector();
export const toggleRightInspector = () => showRightInspector.update((v) => !v);
export const leftSidebarWidth = () => leftSidebarWidthSignal();
export const setLeftSidebarWidth = (w: number) => setClamped(leftSidebarWidthSignal, w, 280, 480);
export const rightInspectorWidth = () => rightInspectorWidthSignal();
export const setRightInspectorWidth = (w: number) => setClamped(rightInspectorWidthSignal, w, 240, 420);

const closeOverlay = (kind: "palette" | "race" | "compare") => overlaySignal.update((o) => (o.kind === kind ? { kind: "none" } : o));
const toggleOverlay = (kind: "palette" | "race") => overlaySignal.update((o) => (o.kind === kind ? { kind: "none" } : { kind }));
export const workspaceOverlayState = () => overlaySignal();
export const workspaceDialogRequest = () => workspaceDialogRequestSignal();
export function requestImportDialog(tab?: "figma" | "paste" | "files"): void {
  overlaySignal.set({ kind: "none" });
  workspaceDialogRequestSignal.set({ kind: "import", tab, seq: nextWorkspaceDialogSeq++ });
}
export function requestExportDialog(
  format?: "html" | "figma-svg" | "react-tailwind" | "swiftui" | "tokens" | "png",
): void {
  overlaySignal.set({ kind: "none" });
  workspaceDialogRequestSignal.set({ kind: "export", format, seq: nextWorkspaceDialogSeq++ });
}
export function clearWorkspaceDialogRequest(seq?: number): void {
  workspaceDialogRequestSignal.update((cur) => (cur && (seq === undefined || cur.seq === seq) ? null : cur));
}
export const isCommandPaletteOpen = () => overlaySignal().kind === "palette";
export const isRaceBoardOpen = () => overlaySignal().kind === "race";
export const isCompareModalOpen = () => overlaySignal().kind === "compare";
export const toggleCommandPalette = () => toggleOverlay("palette");
export const closeCommandPalette = () => closeOverlay("palette");
export const toggleRaceBoard = () => toggleOverlay("race");
export const closeRaceBoard = () => closeOverlay("race");
export const openCompareModal = (refId?: string | null) =>
  overlaySignal.update((o) => {
    const prev = o.kind === "compare" ? o.refId : null;
    return { kind: "compare", refId: refId === undefined ? prev : refId };
  });
export const closeCompareModal = () => closeOverlay("compare");
export const activeCompareRefId = (): string | null => { const o = overlaySignal(); return o.kind === "compare" ? o.refId : null; };
export const setActiveCompareRefId = (id: string | null) =>
  overlaySignal.update((o) => (o.kind === "compare" ? { kind: "compare", refId: id } : o));

export const isSettingsOpen = () => showSettingsDialog();
export const activeSettingsTab = () => settingsTabSignal();
export const setSettingsTab = (tab: SettingsTab) => settingsTabSignal.set(tab);
export function openSettingsDialog(tab?: SettingsTab): void {
  batch(() => {
    settingsTabSignal.set(isSettingsTab(tab) ? tab : "general");
    showSettingsDialog.set(true);
  });
}
export function closeSettingsDialog(): void {
  batch(() => {
    showSettingsDialog.set(false);
    settingsTabSignal.set("general");
  });
}
export const activeCommentId = () => selectedCommentIdSignal();
export const setActiveCommentId = (id: string | null) => selectedCommentIdSignal.set(id);
export const pendingComposerInsert = () => pendingComposerInsertSignal();
export const queueComposerInsert = (snippet: string) =>
  batch(() => { pendingComposerInsertSignal.set(snippet); showChatDrawer.set(true); overlaySignal.set({ kind: "none" }); });
export function consumeComposerInsert(): string | null {
  const val = pendingComposerInsertSignal();
  if (val !== null) pendingComposerInsertSignal.set(null);
  return val;
}
export const activeReferencePreview = () => referencePreviewSignal();
export const openReferencePreview = (payload: ReferencePreviewPayload) => referencePreviewSignal.set(payload);
export const closeReferencePreview = () => referencePreviewSignal.set(null);
export const isDeviceChromeEnabled = () => showDeviceChrome();
export const toggleDeviceChrome = () => showDeviceChrome.update((v) => !v);
export const currentSaveStatus = () => saveStatus();
export const currentPreviewRevision = () => previewRevision();
export const bumpPreviewRevision = () => previewRevision.update((n) => n + 1);
export const currentToast = () => workspaceToast();

export function dismissToast(): void {
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = undefined;
  workspaceToast.set(null);
}
export function showToast(message: string, tone: WorkspaceToast["tone"] = "info"): void {
  const clean = message
    .replace(/`/g, "")
    .trim()
    .replace(/^(?:Error:\s*)+/i, "")
    .replace(/:\s*(?:Error:\s*)+/gi, ": ");
  if (!clean) return;
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  workspaceToast.set({ id: nextToastId++, message: clean, tone });
  toastTimer = setTimeout(dismissToast, 4500);
}
export const setSaveStatus = (status: string, toastTone?: WorkspaceToast["tone"]) => {
  saveStatus.set(status);
  if (toastTone) showToast(status, toastTone);
};

const chatTextSelectionSignal = signal("");
export const activeChatTextSelection = () => chatTextSelectionSignal();
export const setActiveChatTextSelection = (text: string) => chatTextSelectionSignal.set(text);
export const clearActiveChatTextSelection = () => {
  if (chatTextSelectionSignal()) chatTextSelectionSignal.set("");
};
