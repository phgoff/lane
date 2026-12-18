import { readFile } from "fs/promises";
import {
  batch, cleanup as onCleanup, Clipboard, colorScheme, computed, effect, keymap,
  setColorScheme, signal, Text, token, untracked, View, WebView,
  type JSX, type PixelSize, type Point, type Signal, type ViewProps, type WebViewRef,
} from "nsh";
import { Button, Input, NavPage } from "nsh/base";
import { nativeFocusWebViewNode, nativePrepareCanvasFileDrops } from "../bridge/core";
import { GhostBuildingArtboard } from "../components/AgentCanvasCursor";
import { buildFrameActions, buildReferenceActions, popupCanvasMenu, type CanvasActionHost } from "../components/canvas-actions";
import { createCanvasFrameIndex } from "../components/canvas-frame-index";
import { createCanvasPointer, type CanvasPointerController } from "../components/canvas-pointer";
import { createCanvasRaceLayouts, createCanvasVectorStage, type CanvasRaceLayout, type CanvasVectorStage } from "../components/canvas-vector-stage";
import {
  CanvasAgentCursorLayer, CanvasFrameArtboard, CanvasRaceSectionArtboards, CanvasReferenceCard, WINDOWS_WEBVIEW2_NOTICE,
} from "../components/CanvasArtboardSurface";
import { CommentPinList, CommentPopoverHost } from "../components/CanvasCommentLayer";
import { CanvasOverlayHeaders, FrameMeasureGuideLayer } from "../components/CanvasOverlayHeaders";
import { ChatDrawer } from "../components/ChatDrawer";
import { ChatModelPicker } from "../components/ChatModelPicker";
import { CommandPalette } from "../components/CommandPalette";
import { CompareReferenceModal } from "../components/CompareReferenceModal";
import { FramePresetMenu } from "../components/FramePresetMenu";
import { LivePreviewOverlay } from "../components/LivePreviewOverlay";
import { isMetalCanvasEnabled, NativeCanvasSurface } from "../components/NativeCanvasSurface";
import { RaceBoard } from "../components/RaceBoard";
import { ReferencePreviewModal } from "../components/ReferencePreviewModal";
import { SettingsDialog } from "../components/SettingsDialog";
import { SidebarResizeHandle } from "../components/SidebarResizeHandle";
import { SquadPickerPopover } from "../components/SquadPickerPopover";
import { computeCanvasBounds, createWorkspaceCamera, syncFrameWebViewConfig, type WorkspaceCamera } from "../components/workspace-camera";
import { createWorkspaceExportDialog, WorkspaceExportDialog } from "../components/WorkspaceExportDialog";
import { createWorkspaceImportDialog, WorkspaceImportDialog } from "../components/WorkspaceImportDialog";
import { WorkspaceInspectorPane, type WorkspaceCommentFilter } from "../components/WorkspaceInspectorPane";
import { WorkspaceToastBanner } from "../components/WorkspaceToast";
import { nav } from "../nav";
import {
  activeAcpHarness, activeAgentCanvasActivity, activeAgentModelLabel, activeChatTextSelection, activeCommentId, activeFrameId as currentFrameId,
  activeInspectorTab, activePageId as currentPageId, activeReferencePreview, activeWorkingFrameIds,
  addCanvasPage, addComment, addFrame, beginLayerSelection, canRedo, canUndo,
  canvasReferenceDropPath, canvasSelectionRevision, clearActiveChatTextSelection, clearWorkspaceDialogRequest, closeCompareModal, closeRaceBoard,
  closeReferencePreview, closeSettingsDialog, commentsForProject, copiedFramePresentations,
  copyFramesToClipboard, createMultiDropPlacer, currentCanvasTool as selectedTool, currentPickedElement, currentToast,
  currentZoom, cutFramesToClipboard, DEFAULT_REFERENCE_SIZE, deleteCanvasPage, deleteFrame,
  deleteFrames, deletePickedElement, dismissToast, duplicateFrames, hasFrameClipboard,
  importCanvasReferenceFile, importCanvasReferenceImage, invalidateProjectCaches, isAgentBusy,
  isChatDrawerOpen, isCommandPaletteOpen, isCompareModalOpen, isDeviceChromeEnabled,
  isDomInlineEditing, isInlineEditing, isLeftSidebarOpen, isRaceBoardOpen, isRaceRunning,
  isReferenceImageFile, isResolvingLayerSelection, isRightInspectorOpen, isSettingsOpen,
  isSpaceHeld, leftSidebarWidth, loadChatHistory, moveFramesByDelta, openProjectFolder, openReferencePreview,
  openSettingsDialog, pasteFramesFromClipboard, pendingCommentPin, pickedElements, projectBySlug,
  queueComposerInsert, racesForProject, redoProject, referenceAssetUrl, referencesForPage,
  refreshRacesForProject, removeCanvasReference, renameCanvasPage, rightInspectorWidth,
  selectedFrameIds as currentFrameIds, setActiveCommentId, setActiveFrameId, setActivePageId,
  setCanvasTool, setDomInlineEditing, setPendingCommentPin, setPickedElement, setUiInputFocused,
  showToast, squadPlayerForFrame, syncProjectRevision, syncZoomFromScroll, toggleChatDrawer, toggleDeviceChrome,
  toggleRaceBoard, toggleRightInspector, undoProject, updateCanvasReference, updateFrame, visibleCursorTargetsForFrame,
  workspaceDialogRequest,
} from "../store";
import { canvasClipboard } from "../store/clipboard";
import { refreshSnapshotsForProject } from "../store/index";
import { releaseProjectSnapshotSignals } from "../store/snapshots";
import { isFrameInPaddedViewport } from "../store/snapshots";
import type { CanvasReference, DesignFrame } from "../types";
import {
  basenamePath, formatShortcut, isDesktopOs, isLinuxOs, isWindowsOs, toolTooltip,
  UiButton, UiDivider, UiIcon, UiIconButton, UiPopover,
  SQUIRCLE,
} from "../ui";
import { chromeOffsets, type DevicePresetSpec } from "../ui/device-catalog";
import { glassStyle } from "../ui/glass";
import { ThinkingOrb } from "../ui/ThinkingOrb";

const STATIC_MOUNT_LIMIT = 24;
const METAL_EAGER_FRAME_LIMIT = 12;
const MAX_PASSIVE_HEADERS = 24;
const GHOST_W = 393;
const GHOST_H = 852;

function hitTestPageFrame(
  frames: readonly DesignFrame[],
  chrome: boolean,
  docX: number,
  docY: number,
): DesignFrame | null {
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const f = frames[i];
    const o = chromeOffsets(f, chrome);
    const x0 = f.x;
    const y0 = f.y;
    const x1 = f.x + f.width + o.padLeft + o.padRight;
    const y1 = f.y + f.height + o.padTop + o.padBottom;
    if (docX >= x0 && docX <= x1 && docY >= y0 && docY <= y1) return f;
  }
  return null;
}

function selectVisibleHeaderFrames(
  frames: readonly DesignFrame[],
  cam: ReturnType<WorkspaceCamera["viewportCamera"]>,
  chrome: boolean,
  sel: ReadonlySet<string>,
  work: ReadonlySet<string>,
  ren: string | null,
  activeId: string | null,
): DesignFrame[] {
  const z = cam.zoom;
  const large = frames.length > MAX_PASSIVE_HEADERS;
  const minVisualW = large ? 48 : 16;
  const priority: DesignFrame[] = [];
  const passive: DesignFrame[] = [];
  const keepSelected = sel.size <= 12;

  for (const f of frames) {
    const copy = copiedFramePresentations.get(f);
    if (copy && !copy.presented()) continue;
    const isPriority = f.id === activeId || f.id === ren || work.has(f.id) || (keepSelected && sel.has(f.id));
    if (isPriority) {
      priority.push(f);
      continue;
    }
    const o = chromeOffsets(f, chrome);
    if ((f.width + o.padLeft + o.padRight) * z < minVisualW) continue;
    if (large && !isFrameInPaddedViewport(f, cam, 0.25)) continue;
    passive.push(f);
  }
  if (passive.length <= MAX_PASSIVE_HEADERS) {
    const keepIds = new Set<string>();
    for (const f of priority) keepIds.add(f.id);
    for (const f of passive) keepIds.add(f.id);
    return frames.filter((f) => keepIds.has(f.id));
  }
  const vpCx = cam.viewportW * 0.5;
  const vpCy = cam.viewportH * 0.5;
  const scored = passive.map((f) => ({
    f,
    dist: Math.hypot(
      (f.x - cam.worldOriginX) * z + cam.panX + (f.width * z) * 0.5 - vpCx,
      (f.y - cam.worldOriginY) * z + cam.panY + (f.height * z) * 0.5 - vpCy,
    ),
  }));
  scored.sort((a, b) => a.dist - b.dist);
  return [...priority, ...scored.slice(0, MAX_PASSIVE_HEADERS).map((s) => s.f)];
}
const EMPTY_SET: ReadonlySet<string> = new Set();
const cachedWebViewAvailable = signal(false);
function probeWebViewAvailable(): void {
  if (untracked(cachedWebViewAvailable)) return;
  try {
    void WebView.available().then((ok) => { if (ok) cachedWebViewAvailable.set(true); }, () => {});
  } catch {}
}
const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const TOOL_BTN = "size-7 items-center justify-center transition-transform duration-150 active:scale-[0.97] rounded-full";
const ZOOM_ROW = "h-7 flex-row items-center justify-between px-2 rounded-md hover:bg-dropdown-hover/15";

type ActivePopover =
  | { kind: "none" }
  | { kind: "page-menu"; actionPageId: string | null }
  | { kind: "zoom" } | { kind: "canvas-preset" } | { kind: "sidebar-preset" }
  | { kind: "model-picker" } | { kind: "squad-picker" }
  | { kind: "tree-menu"; id: string };

type InlineEdit =
  | { kind: "none" }
  | { kind: "rename-frame"; frameId: string; draft: string }
  | { kind: "rename-page"; pageId: string; draft: string };

type SimplePopoverKind = "zoom" | "canvas-preset" | "sidebar-preset" | "model-picker" | "squad-picker";

const CANVAS_TOOLS = [
  { id: "select" as const, testID: "tool-select", label: "Select (V)", icon: "Pointer" as const },
  { id: "hand" as const, testID: "tool-hand", label: "Pan (H)", icon: "Hand" as const },
  { id: "comment" as const, testID: "tool-comment", label: "Comment (C)", icon: "MessageSquare" as const },
] as const;

const ZOOM_PRESETS = [
  { label: "Fit canvas", key: "shift+1", kind: "fit" as const },
  { label: "Zoom to 50%", zoom: 0.5, kind: "set" as const },
  { label: "Zoom to 100%", key: "mod+0", zoom: 1.0, kind: "set" as const },
  { label: "Zoom to 200%", zoom: 2.0, kind: "set" as const },
] as const;

export interface WindowsWebViewOverlayFlags {
  settingsOpen: boolean;
  commandPaletteOpen: boolean;
  exportOpen: boolean;
  importOpen?: boolean;
  raceBoardOpen: boolean;
  livePreviewOpen: boolean;
  compareRefOpen: boolean;
  referencePreviewOpen: boolean;
  modelPickerOpen: boolean;
  squadPickerOpen: boolean;
  presetMenuOpen: boolean;
  otherPopoverOpen?: boolean;
}

export function shouldSuppressLiveWebViews(
  flags: WindowsWebViewOverlayFlags,
  os?: string,
): boolean {
  if (!isWindowsOs(os)) return false;
  return (
    flags.settingsOpen ||
    flags.commandPaletteOpen ||
    flags.exportOpen ||
    Boolean(flags.importOpen) ||
    flags.raceBoardOpen ||
    flags.livePreviewOpen ||
    flags.compareRefOpen ||
    flags.referencePreviewOpen ||
    flags.modelPickerOpen ||
    flags.squadPickerOpen ||
    flags.presetMenuOpen ||
    Boolean(flags.otherPopoverOpen)
  );
}

const sameListRef = <T,>(prev: T[] | undefined, next: T[]) =>
  prev && prev.length === next.length && prev.every((item, i) => item === next[i]) ? prev : next;

function resolveDropOrigin(
  camera: WorkspaceCamera, pagePosition: Point | undefined,
  occupied: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
): Point {
  const vp = camera.viewportSize();
  const toDoc = (pt: Point) => ({ x: Math.round(camera.screenToDocX(pt.x)), y: Math.round(camera.screenToDocY(pt.y)) });
  const center = { x: vp.width / 2, y: vp.height / 2 };
  const init = toDoc(pagePosition ? camera.viewportPoint(pagePosition) : center);
  if (pagePosition) return init;
  const { width, height } = DEFAULT_REFERENCE_SIZE;
  const pts = [center, ...[0.2, 0.5, 0.75].flatMap((y) => [0.2, 0.5, 0.75].map((x) => ({ x: vp.width * x, y: vp.height * y })))];
  return pts.map(toDoc).find(({ x, y }) => occupied.every((o) =>
    x + width + 16 <= o.x || x >= o.x + o.width + 16 || y + height + 24 <= o.y || y >= o.y + o.height + 24,
  )) ?? init;
}

function WorkspaceTransferMenu(props: { onOpenImport: () => void; onOpenExportHtml: () => void }) {
  const open = signal(false);
  return (
    <UiPopover
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      placement="bottom"
      align="end"
      offset={6}
      closeOnEscape
      closeOnPressOutside
      popupClass={`w-60 gap-0.5 border p-1 rounded-[10px] ${SQUIRCLE} shadow-md`}
      trigger={
        <Button
          testID="transfer-toolbar"
          accessibilityLabel="Import and export"
          tooltip={open() ? undefined : toolTooltip("Import and export")}
          class={`h-7 shrink-0 flex-row items-center gap-0.5 px-1.5 rounded-md ${SQUIRCLE} hover:bg-field active:scale-[0.97]`}
          classList={{ "bg-selection-row": open() }}
        >
          <UiIcon name="Upload" size={13.5} tone={open() ? "foreground" : "icon"} />
          <UiIcon name="ChevronDown" size={10} tone="icon-muted" />
        </Button>
      }
    >
      <View testID="transfer-menu-popover" class="gap-0.5">
        <Button
          testID="import-toolbar"
          accessibilityLabel="Import"
          onPress={() => { open.set(false); props.onOpenImport(); }}
          class="flex-row items-center gap-2 px-2 py-1.5 rounded-md hover:bg-dropdown-hover/15"
        >
          <UiIcon name="Upload" size={13} tone="icon" />
          <View class="flex-1 min-w-0">
            <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}] line-clamp-1`}>Import</Text>
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">Figma, SVG, HTML, tokens</Text>
          </View>
        </Button>
        <Button
          testID="export-html-toolbar"
          accessibilityLabel="Export"
          onPress={() => { open.set(false); props.onOpenExportHtml(); }}
          class="flex-row items-center gap-2 px-2 py-1.5 rounded-md hover:bg-dropdown-hover/15"
        >
          <UiIcon name="Download" size={13} tone="icon" />
          <View class="flex-1 min-w-0">
            <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}] line-clamp-1`}>Export</Text>
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">HTML, Figma SVG, React, tokens</Text>
          </View>
        </Button>
      </View>
    </UiPopover>
  );
}

function WorkspaceHeader(props: { slug: string; leftWidth: number; onOpenImport: () => void; onOpenExportHtml: () => void; onDismissOverlays: () => void; pageControl: JSX.Element }) {
  const projectDir = () => (projectBySlug(props.slug)?.projectDir ?? "").trim();
  return (
    <View onPressDown={props.onDismissOverlays} class="h-9 shrink-0 flex-row items-center border-b border-hairline bg-background">
      <If when={isChatDrawerOpen()}>
        <View testID="workspace-title" class="h-full shrink-0 flex-row items-center gap-1 border-r border-hairline bg-sidebar px-3" style={{ width: props.leftWidth }}>
          <Text class={`flex-1 min-w-0 text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}>
            {projectBySlug(props.slug)?.project.name ?? props.slug}
          </Text>
          <If when={Boolean(projectDir())}>
            <UiIconButton
              testID="open-project-folder-btn"
              icon="ExternalLink"
              accessibilityLabel="Open project folder"
              tooltip={`Open folder · ${projectDir()}`}
              onPress={() => openProjectFolder(props.slug)}
            />
          </If>
          <UiIconButton icon="PanelLeft" accessibilityLabel="Toggle chat sidebar" tooltip={`Collapse chat (${formatShortcut("mod+\\")})`} onPress={toggleChatDrawer} />
        </View>
      </If>
      <View testID="workspace-toolbar" class="h-full flex-1 min-w-0 flex-row items-center justify-between gap-2 px-3">
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <If when={!isChatDrawerOpen()}><UiButton label="Chat" icon="PanelLeft" size="sm" variant="ghost" tooltip={`Open chat (${formatShortcut("mod+\\")})`} onPress={toggleChatDrawer} /></If>
          {props.pageControl}
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <UiIconButton icon="Undo2" accessibilityLabel="Undo" tooltip={`Undo (${formatShortcut("mod+z")})`} disabled={isAgentBusy(props.slug) || !canUndo()} onPress={() => undoProject(props.slug)} />
          <UiIconButton icon="Redo2" accessibilityLabel="Redo" tooltip={`Redo (${formatShortcut("mod+shift+z")})`} disabled={isAgentBusy(props.slug) || !canRedo()} onPress={() => redoProject(props.slug)} />
          <UiIconButton icon="RefreshCw" accessibilityLabel="Reload" tooltip={`Reload project (${formatShortcut("mod+shift+r")})`} onPress={() => invalidateProjectCaches(props.slug)} />
          <UiDivider vertical />
          <UiIconButton testID="tool-play" icon="Play" accessibilityLabel="Preview (P)" tooltip="Preview (P)" onPress={() => setCanvasTool("play")} />
          <UiIconButton testID="tool-race" icon="GitCompare" accessibilityLabel="Race" tooltip={isRaceBoardOpen() ? undefined : `Race Board (${formatShortcut("mod+r")})`} active={isRaceBoardOpen()} onPress={toggleRaceBoard} />
          <WorkspaceTransferMenu onOpenImport={props.onOpenImport} onOpenExportHtml={props.onOpenExportHtml} />
          <UiDivider vertical />
          <UiIconButton testID="open-settings-btn" icon="Sliders" accessibilityLabel="Settings" tooltip={`Settings (${formatShortcut("mod+,")})`} onPress={openSettingsDialog} />
          <UiIconButton icon={colorScheme() === "dark" ? "Sun" : "Moon"} accessibilityLabel={colorScheme() === "dark" ? "Light" : "Dark"} tooltip={colorScheme() === "dark" ? "Switch to Light" : "Switch to Dark"} onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")} />
          <UiIconButton icon="PanelRight" accessibilityLabel="Inspector" tooltip={`Toggle inspector (${formatShortcut("mod+shift+i")})`} active={isRightInspectorOpen()} onPress={toggleRightInspector} />
        </View>
      </View>
    </View>
  );
}

function WorkspacePageMenu(props: {
  slug: string; pages: () => ReadonlyArray<{ id: string; title: string }>; allFrames: () => DesignFrame[];
  activePageId: () => string; isTurnBusy: () => boolean; popover: Signal<ActivePopover>;
  inlineEdit: Signal<InlineEdit>; onCommitPageRename: (pageId: string) => void; camera: WorkspaceCamera;
}) {
  const actionPageId = () => { const p = props.popover(); return p.kind === "page-menu" ? p.actionPageId : null; };
  const editingPage = () => { const e = props.inlineEdit(); return e.kind === "rename-page" ? e : null; };
  return (
    <UiPopover
      open={props.popover().kind === "page-menu"}
      onOpenChange={(e) => {
        if (e.open) { props.popover.set({ kind: "page-menu", actionPageId: null }); return; }
        if (props.popover().kind === "page-menu") props.popover.set({ kind: "none" });
        if (props.inlineEdit().kind === "rename-page") { props.inlineEdit.set({ kind: "none" }); setUiInputFocused(false); }
      }}
      placement="bottom" align="start" offset={6} closeOnEscape closeOnPressOutside
      popupClass={`w-52 gap-1 border p-1.5 rounded-[10px] ${SQUIRCLE} shadow-md`}
      trigger={
        <Button testID="page-menu-trigger" accessibilityLabel="Switch page" class={`h-6 min-w-0 shrink flex-row items-center gap-1.5 px-2 bg-field hover:bg-muted max-w-65 rounded-md ${SQUIRCLE}`}>
          <UiIcon name="Layers" size={11.5} tone="icon" />
          <Text class={`min-w-0 shrink text-foreground ${CTRL} line-clamp-1`}>{props.pages().find((pg) => pg.id === props.activePageId())?.title ?? "Page 1"}</Text>
          <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
        </Button>
      }
    >
      <View testID="page-menu-popover" class="w-full gap-1">
        <Each of={props.pages()} key={(pg) => pg.id}>
          {(pg) => {
            const active = () => props.activePageId() === pg().id;
            return (
              <View class="w-full gap-1">
                <If
                  when={editingPage()?.pageId === pg().id}
                  else={
                    <View class="w-full h-7 flex-row items-center justify-between gap-1 px-1.5 rounded-md hover:bg-field">
                      <Button
                        onPress={() => {
                          setActivePageId(pg().id);
                          setActiveFrameId(props.allFrames().find((f) => f.page === pg().id && !f.hidden)?.id ?? null);
                          props.camera.setLastFitKey(`${props.slug}:${pg().id}`);
                          props.camera.fitCanvasToFrames();
                          props.popover.set({ kind: "none" });
                        }}
                        class="flex-1 min-w-0 h-full flex-row items-center gap-2 px-1"
                      >
                        <Text class={`flex-1 text-left text-foreground ${CTRL} line-clamp-1 font-[${token(active() ? "weight-emphasis" : "weight-regular")}]`}>{pg().title}</Text>
                        <If when={active()}><UiIcon name="Check" size={12} tone="accent" /></If>
                      </Button>
                      <UiPopover
                        open={actionPageId() === pg().id}
                        onOpenChange={(e) => props.popover.set({ kind: "page-menu", actionPageId: e.open ? pg().id : null })}
                        placement="right" align="start" offset={4} popupClass="w-32 gap-0.5 rounded-lg border p-1 shadow-md"
                        trigger={
                          <Button accessibilityLabel={`Page options for ${pg().title}`} disabled={props.isTurnBusy()} class="size-6 shrink-0 items-center justify-center rounded-md bg-transparent">
                            <View class="flex-row items-center gap-0.5">
                              <View class="size-0.5 rounded-full bg-muted-foreground" /><View class="size-0.5 rounded-full bg-muted-foreground" /><View class="size-0.5 rounded-full bg-muted-foreground" />
                            </View>
                          </Button>
                        }
                      >
                        <Button onPress={() => { props.popover.set({ kind: "page-menu", actionPageId: null }); props.inlineEdit.set({ kind: "rename-page", pageId: pg().id, draft: pg().title }); }} class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-field focus-visible:bg-field">
                          <UiIcon name="Pencil" size={12} /><Text class={`text-foreground ${CTRL}`}>Rename</Text>
                        </Button>
                        <If when={props.pages().length > 1}>
                          <Button onPress={() => { props.popover.set({ kind: "page-menu", actionPageId: null }); deleteCanvasPage(props.slug, pg().id); }} class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-field focus-visible:bg-field">
                            <UiIcon name="Trash2" size={12} tone="destructive" /><Text class={`text-destructive ${CTRL}`}>Delete</Text>
                          </Button>
                        </If>
                      </UiPopover>
                    </View>
                  }
                >
                  <View class="w-full flex-row items-center gap-1 px-1">
                    <Input
                      accessibilityLabel="Rename page" value={editingPage()?.draft ?? ""}
                      onFocus={() => setUiInputFocused(true)} onBlur={() => props.onCommitPageRename(pg().id)}
                      onChange={({ value }) => props.inlineEdit.set({ kind: "rename-page", pageId: pg().id, draft: value })}
                      onSubmit={() => props.onCommitPageRename(pg().id)}
                      class={`flex-1 h-6 rounded border border-ring bg-field px-1.5 text-foreground ${CTRL}`}
                    />
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
        <UiDivider />
        <Button
          testID="add-page-btn" accessibilityLabel="New page" disabled={props.isTurnBusy()}
          onPress={() => { const created = addCanvasPage(props.slug); props.popover.set({ kind: "none" }); if (created) props.camera.setLastFitKey(`${props.slug}:${created.id}`); }}
          class="w-full h-7 flex-row items-center px-2.5 rounded-md hover:bg-field focus-visible:bg-field"
        >
          <Text class={`text-foreground ${CTRL} line-clamp-1`}>New page</Text>
        </Button>
      </View>
    </UiPopover>
  );
}

function CanvasBottomCapsule(props: {
  camera: WorkspaceCamera; currentTool: () => string; isTurnBusy: () => boolean;
  popover: Signal<ActivePopover>; setSimplePopover: (k: SimplePopoverKind, open: boolean) => void;
  onAddPresetFrame: (spec: DevicePresetSpec) => void;
}) {
  const presetOpen = () => props.popover().kind === "canvas-preset";
  const zoomOpen = () => props.popover().kind === "zoom";
  return (
    <View class="absolute left-0 right-0 bottom-4 items-center" style={{ pointerEvents: "box-none" }}>
      <View class="flex-row items-center gap-2">
        <View testID="bottom-tool-capsule" class="h-10 flex-row items-center gap-1 border px-1.5 rounded-full shadow-md" style={glassStyle("clear")}>
          {CANVAS_TOOLS.map((t) => (
            <Button
              testID={t.testID} accessibilityLabel={t.label} onPress={() => setCanvasTool(t.id)} tooltip={toolTooltip(t.label, "top")}
              class={TOOL_BTN} classList={{ "bg-selection-row": props.currentTool() === t.id, "bg-transparent hover:bg-field": props.currentTool() !== t.id }}
            >
              <UiIcon name={t.icon} size={13.5} tone={props.currentTool() === t.id ? "foreground" : "icon"} />
            </Button>
          ))}
          <UiPopover
            open={presetOpen()} onOpenChange={(e) => props.setSimplePopover("canvas-preset", e.open)}
            placement="top" align="start" offset={10} closeOnEscape closeOnPressOutside popupClass={`border p-0 rounded-xl ${SQUIRCLE} shadow-md`}
            trigger={
              <Button testID="tool-frame-preset" accessibilityLabel="Add frame preset" disabled={props.isTurnBusy()} tooltip={toolTooltip("Frame presets", "top")} class={TOOL_BTN} classList={{ "bg-selection-row": presetOpen(), "bg-transparent hover:bg-field": !presetOpen() }}>
                <UiIcon name="Frame" size={13.5} tone={presetOpen() ? "foreground" : "icon"} />
              </Button>
            }
          >
            <FramePresetMenu onSelectPreset={props.onAddPresetFrame} />
          </UiPopover>
          <Button testID="tool-device" accessibilityLabel="Device chrome" onPress={() => toggleDeviceChrome()} tooltip={toolTooltip("Device chrome", "top")} class={TOOL_BTN} classList={{ "bg-selection-row": isDeviceChromeEnabled(), "bg-transparent hover:bg-field": !isDeviceChromeEnabled() }}>
            <UiIcon name="Smartphone" size={13.5} tone={isDeviceChromeEnabled() ? "foreground" : "icon"} />
          </Button>
          <UiDivider vertical />
          <Button testID="bottom-ask-agent" accessibilityLabel="Chat" onPress={() => toggleChatDrawer()} tooltip={toolTooltip(`Chat (${formatShortcut("mod+\\")})`, "top")} class="h-7 flex-row items-center gap-1.5 px-2.5 transition-transform duration-150 active:scale-[0.97] rounded-full" classList={{ "bg-selection-row": isChatDrawerOpen(), "bg-transparent hover:bg-field": !isChatDrawerOpen() }}>
            <If when={props.isTurnBusy()} else={<UiIcon name="Sparkles" size={12.5} tone={isChatDrawerOpen() ? "foreground" : "icon"} />}><ThinkingOrb active state="working" size={14} /></If>
            <Text class={`text-foreground ${CTRL} line-clamp-1`}>Chat</Text>
          </Button>
        </View>

        <View class="h-10 flex-row items-center gap-0.5 border px-1.5 rounded-full shadow-md" style={glassStyle("clear")}>
          <UiIconButton icon="Minus" size={12} testID="zoom-out-button" accessibilityLabel="Zoom out" tooltip="Zoom out" onPress={() => props.camera.handleStepZoom(-10)} class="size-7" />
          <UiPopover
            open={zoomOpen()} onOpenChange={(e) => props.setSimplePopover("zoom", e.open)}
            placement="top" align="center" offset={8} closeOnEscape closeOnPressOutside popupClass={`w-44 gap-0.5 border p-1 rounded-[10px] ${SQUIRCLE} shadow-md`}
            trigger={
              <Button testID="zoom-menu-trigger" accessibilityLabel="Zoom menu" class="h-7 flex-row items-center gap-1 px-2 hover:bg-field rounded-full">
                <Text class={`text-foreground ${CTRL} line-clamp-1 tabular-nums`}>{`${currentZoom()}%`}</Text>
                <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
              </Button>
            }
          >
            <View testID="zoom-menu-popover" class="gap-0.5">
              {ZOOM_PRESETS.map((item) => (
                <Button onPress={() => { if (item.kind === "fit") props.camera.fitCanvasToFrames(); else props.camera.handleSetZoom(item.zoom); props.popover.set({ kind: "none" }); }} class={ZOOM_ROW}>
                  <Text class={`text-foreground ${CTRL}`}>{item.label}</Text>
                  {"key" in item ? <Text class={`text-muted-foreground ${CTRL}`}>{formatShortcut(item.key)}</Text> : null}
                </Button>
              ))}
              <UiDivider />
              {([{ label: "Zoom in", delta: 10, key: "+" }, { label: "Zoom out", delta: -10, key: "-" }] as const).map((s) => (
                <Button onPress={() => { props.camera.handleStepZoom(s.delta); props.popover.set({ kind: "none" }); }} class={ZOOM_ROW}>
                  <Text class={`text-foreground ${CTRL}`}>{s.label}</Text><Text class={`text-muted-foreground ${CTRL}`}>{s.key}</Text>
                </Button>
              ))}
            </View>
          </UiPopover>
          <UiIconButton icon="Plus" size={12} testID="zoom-in-button" accessibilityLabel="Zoom in" tooltip="Zoom in" onPress={() => props.camera.handleStepZoom(10)} class="size-7" />
          <Button accessibilityLabel="Fit canvas" onPress={() => props.camera.fitCanvasToFrames()} class="h-7 items-center justify-center px-2 hover:bg-field rounded-full">
            <Text class={`text-muted-foreground ${CTRL}`}>Fit</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

function WindowsWebView2Banner(props: { visible: () => boolean; onDismiss: () => void }) {
  return (
    <If when={props.visible()}>
      <View
        testID="windows-webview2-notice"
        class="absolute left-4 right-4 top-3 z-45 items-center"
        style={{ pointerEvents: "box-none" }}
      >
        <View class={`max-w-[520px] flex-row items-center gap-2.5 border border-destructive/40 px-3 py-2 rounded-xl ${SQUIRCLE} shadow-md`} style={glassStyle()}>
          <UiIcon name="AlertTriangle" size={14} tone="destructive" />
          <Text class={`min-w-0 flex-1 text-foreground ${CTRL}`}>{WINDOWS_WEBVIEW2_NOTICE}</Text>
          <UiIconButton icon="X" size={11} class="size-6 shrink-0" accessibilityLabel="Dismiss WebView2 notice" onPress={props.onDismiss} />
        </View>
      </View>
    </If>
  );
}

function WorkspaceOverlays(props: {
  slug: string; foreground: () => boolean; leftWidth: () => number; totalFrameCount: () => number;
  currentTool: () => string; sampleWebViewAvailable: () => boolean; popover: Signal<ActivePopover>;
  exportDialog: ReturnType<typeof createWorkspaceExportDialog>;
  importDialog: ReturnType<typeof createWorkspaceImportDialog>;
  activePageId: () => string;
  canvasRaceLayouts: () => CanvasRaceLayout[]; camera: WorkspaceCamera;
}) {
  return (
    <>
      <ChatModelPicker slug={props.slug} docked open={props.foreground() && props.popover().kind === "model-picker" && isLeftSidebarOpen()} onClose={() => props.popover.set({ kind: "none" })} />
      <SquadPickerPopover slug={props.slug} docked open={props.foreground() && props.popover().kind === "squad-picker" && isLeftSidebarOpen()} onClose={() => props.popover.set({ kind: "none" })} />
      <If when={props.foreground() && isRaceBoardOpen()}>
        <RaceBoard
          slug={props.slug} leftOffset={isLeftSidebarOpen() ? props.leftWidth() + 12 : 12} rightOffset={isRightInspectorOpen() ? rightInspectorWidth() + 12 : 12}
          onFocusRace={(raceId) => {
            closeRaceBoard();
            requestAnimationFrame(() => {
              const r = props.canvasRaceLayouts().find((x) => x.race.raceId === raceId);
              if (r) props.camera.focusRectOnCanvas({ x: r.sectionX, y: r.sectionY, width: r.sectionW, height: r.sectionH });
              else props.camera.fitCanvasToFrames();
            });
          }}
        />
      </If>
      <If when={props.foreground() && isCommandPaletteOpen()}><CommandPalette slug={props.slug} /></If>
      <If when={props.foreground() && isSettingsOpen()}><SettingsDialog /></If>
      <ReferencePreviewModal open={props.foreground()} />
      <If when={props.foreground() && isCompareModalOpen()}><CompareReferenceModal slug={props.slug} /></If>
      <If when={props.foreground() && props.exportDialog.open()}><WorkspaceExportDialog slug={props.slug} dialog={props.exportDialog} /></If>
      <If when={props.foreground() && props.importDialog.open()}><WorkspaceImportDialog slug={props.slug} pageId={props.activePageId()} dialog={props.importDialog} /></If>
      <If when={props.totalFrameCount() > 0}><LivePreviewOverlay slug={props.slug} visible={props.foreground() && props.currentTool() === "play"} sampleWebViewAvailable={props.sampleWebViewAvailable()} /></If>
      <If when={currentToast()}>
        {(toast) => (
          <WorkspaceToastBanner
            toast={toast()}
            leftInset={props.currentTool() === "play" || !isChatDrawerOpen() ? 0 : leftSidebarWidth()}
            rightInset={props.currentTool() === "play" || !isRightInspectorOpen() ? 0 : rightInspectorWidth()}
            onDismiss={dismissToast}
          />
        )}
      </If>
    </>
  );
}

export function ProjectWorkspace(props: { slug: string }) {
  const foreground = computed(() => { const r = nav.routes().at(-1); return r?.name === "workspace" && r.slug === props.slug; });
  const retainWarm = computed(() => {
    if (foreground()) return true;
    const routes = nav.routes();
    const top = routes.at(-1), prev = routes.at(-2);
    return top?.name === "projects" && prev?.name === "workspace" && prev.slug === props.slug;
  });
  const activePageId = computed<string>((prev) => (foreground() ? currentPageId() : (prev ?? projectBySlug(props.slug)?.project.pages[0]?.id ?? "page-1")));
  const currentCanvasTool = () => (foreground() ? selectedTool() : "select");
  const activeFrameId = () => (foreground() ? currentFrameId() : null);
  const selectedFrameIds = () => (foreground() ? currentFrameIds() : []);

  let initialized = false, chatHydrateRaf: number | undefined;
  const hydrate = () => {
    if (initialized) return;
    initialized = true;
    batch(() => { syncProjectRevision(props.slug); refreshRacesForProject(props.slug); refreshSnapshotsForProject(props.slug); });
    chatHydrateRaf = requestAnimationFrame(() => { chatHydrateRaf = undefined; loadChatHistory(props.slug); });
  };
  onCleanup(() => {
    if (chatHydrateRaf !== undefined) cancelAnimationFrame(chatHydrateRaf);
    releaseProjectSnapshotSignals(props.slug);
  });
  if (untracked(foreground)) hydrate();
  effect(() => { if (foreground() && !initialized) hydrate(); });

  const commentDraft = signal(""), commentFilter = signal<WorkspaceCommentFilter>("open");
  probeWebViewAvailable();
  const sampleWebViewAvailable = cachedWebViewAvailable;
  const selectedRefIds = signal<string[]>([]);
  const selectedRefId = () => selectedRefIds()[0] ?? null;
  const setSingleSelectedRef = (id: string | null) => selectedRefIds.set(id ? [id] : []);
  const toggleRefInSelection = (id: string) => selectedRefIds.update((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const activePopover = signal<ActivePopover>({ kind: "none" });
  const inlineEdit = signal<InlineEdit>({ kind: "none" });
  const setSimplePopover = (kind: SimplePopoverKind, open: boolean) => {
    if (open) activePopover.set({ kind });
    else if (activePopover().kind === kind) activePopover.set({ kind: "none" });
  };
  const renamingFrameId = () => { const e = inlineEdit(); return e.kind === "rename-frame" ? e.frameId : null; };
  const renameFrameDraft = () => { const e = inlineEdit(); return e.kind === "rename-frame" ? e.draft : ""; };

  const failedRefImages = signal<Record<string, string>>({});
  const refImageSizes = signal<Record<string, { src: string; size: PixelSize }>>({});
  const exportDialog = createWorkspaceExportDialog(() => props.slug);
  const importDialog = createWorkspaceImportDialog(() => props.slug, activePageId);
  effect(() => {
    if (!foreground()) { clearActiveChatTextSelection(); return; }
    const req = workspaceDialogRequest();
    if (!req) return;
    clearWorkspaceDialogRequest(req.seq);
    if (req.kind === "import") {
      exportDialog.close();
      importDialog.show(req.tab);
    } else {
      importDialog.close();
      exportDialog.show(req.format);
    }
  });
  const webView2Unavailable = signal(false);
  const webView2NoticeDismissed = signal(false);
  const suppressLiveWebViews = computed(() => {
    if (!isWindowsOs()) return false;
    const pop = activePopover().kind;
    return shouldSuppressLiveWebViews({
      settingsOpen: isSettingsOpen(),
      commandPaletteOpen: isCommandPaletteOpen(),
      exportOpen: exportDialog.open(),
      importOpen: importDialog.open(),
      raceBoardOpen: isRaceBoardOpen(),
      livePreviewOpen: currentCanvasTool() === "play",
      compareRefOpen: isCompareModalOpen(),
      referencePreviewOpen: Boolean(activeReferencePreview()),
      modelPickerOpen: pop === "model-picker",
      squadPickerOpen: pop === "squad-picker",
      presetMenuOpen: pop === "canvas-preset" || pop === "sidebar-preset",
      otherPopoverOpen: pop !== "none",
    });
  });
  const workspaceWidth = signal(0);
  const effectiveLeftWidth = () => {
    const desired = leftSidebarWidth(), total = workspaceWidth();
    return total <= 0 ? desired : Math.min(desired, Math.max(280, total - (isRightInspectorOpen() ? rightInspectorWidth() : 0) - 360));
  };
  effect(() => { const k = activePopover().kind; if (!isLeftSidebarOpen() && (k === "model-picker" || k === "squad-picker")) activePopover.set({ kind: "none" }); });

  const webViewRefs: Record<string, WebViewRef | undefined> = {};
  const liveElementDeletes = new Map<string, (selector: string) => void>();
  let layerPick: { frameId: string; selector: string; revision: number; additive?: boolean } | undefined;
  let pickTimeout: ReturnType<typeof setTimeout> | undefined;
  let lastEmptyPagePos: Point | null = null, lastBackdropX = Number.NaN, lastBackdropY = Number.NaN;
  let lastBackdropHitFrameId: string | null = null;
  onCleanup(() => clearTimeout(pickTimeout));

  const evalFrame = (fid: string | null | undefined, fn: string, ...args: unknown[]) => {
    if (fid) webViewRefs[fid]?.injectJavaScript(`window.${fn}?.(${args.map((a) => JSON.stringify(a)).join(", ")});`);
  };

  const entry = () => projectBySlug(props.slug), project = () => entry()?.project;
  const isRustSource = () => entry()?.source === "rust", isTurnBusy = () => isAgentBusy(props.slug);
  const useMetalCanvas = computed(() => isMetalCanvasEnabled(isRustSource()));
  const hasRunningRace = computed(() => racesForProject(props.slug).some(isRaceRunning));
  effect(() => { if (foreground() && hasRunningRace()) { const t = setInterval(() => refreshRacesForProject(props.slug), 500); onCleanup(() => clearInterval(t)); } });

  const framesById = computed(() => new Map((project()?.frames ?? []).map((f) => [f.id, f])));
  const allPageFrames = computed(() => (project()?.frames ?? []).filter((f) => f.page === activePageId()));
  const pageFrames = computed(() => allPageFrames().filter((f) => !f.hidden));
  const selectedFrame = computed(() => { const id = activeFrameId(); return id ? (framesById().get(id) ?? null) : null; });
  const allPageReferences = computed(() => referencesForPage(props.slug, activePageId()));
  const visiblePageReferences = computed(() => allPageReferences().filter((r) => !r.hidden));
  const selectedRefIdSet = computed<ReadonlySet<string>>(() => (selectedRefIds().length === 0 ? EMPTY_SET : new Set(selectedRefIds())));
  const visibleRefById = computed(() => new Map(visiblePageReferences().map((r) => [r.id, r])));
  effect(() => { const ids = selectedRefIds(); if (ids.length === 0) return; const kept = ids.filter((id) => visibleRefById().has(id)); if (kept.length !== ids.length) selectedRefIds.set(kept); });

  const pinnedCommentsWithNumber = computed(() => { let n = 0; return commentsForProject(props.slug).filter((c) => typeof c.x === "number" && typeof c.y === "number").map((c) => ({ comment: c, number: ++n })); });
  const showResolvedPins = () => activeInspectorTab() === "comments" && commentFilter() === "resolved";
  const visibleCanvasPinnedComments = computed(() => pinnedCommentsWithNumber().filter((i) => !i.comment.resolved || showResolvedPins()));
  const pinnedCommentsByFrameId = computed(() => {
    const map = new Map<string, ReturnType<typeof pinnedCommentsWithNumber>>();
    for (const item of visibleCanvasPinnedComments()) {
      const fid = item.comment.frameId;
      if (!fid) continue;
      const list = map.get(fid);
      if (list) list.push(item); else map.set(fid, [item]);
    }
    return map;
  });
  const canvasPagePinnedComments = computed(() => visibleCanvasPinnedComments().filter((i) => i.comment.frameId === `page:${activePageId()}`));
  const selectedFrameIdSet = computed<ReadonlySet<string>>(() => {
    const ids = selectedFrameIds(), active = activeFrameId();
    if (ids.length === 0 && !active) return EMPTY_SET;
    const set = new Set<string>(ids); if (active) set.add(active); return set;
  });
  const activeAgentLabel = computed(() => activeAgentModelLabel());
  const activeAgentHarness = computed(() => activeAcpHarness());
  const agentCanvasActivity = computed(() => activeAgentCanvasActivity(props.slug));
  const workingFrameIdSet = computed<ReadonlySet<string>>(() => {
    if (!isTurnBusy()) return EMPTY_SET;
    const ids = activeWorkingFrameIds(props.slug);
    if (ids.length > 0) return new Set(ids);
    const frames = pageFrames(), last = frames[frames.length - 1];
    if (!last) return EMPTY_SET;
    const cur = activeFrameId();
    return new Set([cur && frames.some((f) => f.id === cur) ? cur : last.id]);
  });

  const canvasRaceLayouts = createCanvasRaceLayouts(props.slug, pageFrames, activePageId);
  const showGhostBuildingFrame = computed(() => isTurnBusy() && pageFrames().length === 0 && canvasRaceLayouts().length === 0);
  effect(() => { const id = activeCommentId(); if (foreground() && id && !showResolvedPins() && commentsForProject(props.slug).some((c) => c.id === id && c.resolved)) setActiveCommentId(null); });

  const pageBounds = computed(() => {
    const rows = canvasRaceLayouts();
    let extra: { x: number; y: number; width: number; height: number }[] = [];
    if (rows.length > 0) extra = rows.map((r) => ({ x: r.sectionX, y: r.sectionY, width: r.sectionW, height: r.sectionH }));
    else if (showGhostBuildingFrame()) extra = [{ x: 0, y: 0, width: GHOST_W, height: GHOST_H }];
    return computeCanvasBounds(pageFrames(), visiblePageReferences(), canvasPagePinnedComments().map((i) => i.comment), extra);
  });

  const camera = createWorkspaceCamera(() => `${props.slug}:${activePageId()}`, pageBounds, foreground, useMetalCanvas);
  effect(() => { void isLeftSidebarOpen(); void effectiveLeftWidth(); void isRightInspectorOpen(); void rightInspectorWidth(); if (foreground()) requestAnimationFrame(() => camera.refreshViewportOrigin()); });
  let wasShowingGhost = false;
  effect(() => { const s = showGhostBuildingFrame(); if (s && !wasShowingGhost && foreground()) requestAnimationFrame(() => camera.fitCanvasToFrames()); wasShowingGhost = s; });
  effect(() => { if (foreground()) syncZoomFromScroll(camera.zoom); else activePopover.set({ kind: "none" }); });

  const stageSlot: { current?: CanvasVectorStage } = {};
  const focusFrameWebView = (fid: string) => {
    const ref = webViewRefs[fid];
    ref?.focus();
    if (ref && isLinuxOs()) nativeFocusWebViewNode(ref);
    stageSlot.current?.focusNativeWebView(fid);
  };
  const finishActiveInlineEdit = (commit = true) => {
    if (!untracked(isDomInlineEditing)) return;
    evalFrame(untracked(activeFrameId), "__laneFinishInlineEdit", commit);
    setDomInlineEditing(false);
  };
  const clearPickedElement = () => { finishActiveInlineEdit(true); setSingleSelectedRef(null); setPickedElement(null); };
  const waitForLayerPick = (rev: number) => { clearTimeout(pickTimeout); pickTimeout = setTimeout(() => { if (rev === canvasSelectionRevision() && isResolvingLayerSelection()) setPickedElement(null); }, 1000); };
  const sendLayerPick = (fid: string) => {
    if (layerPick?.frameId !== fid || layerPick.revision !== canvasSelectionRevision() || !webViewRefs[fid]) return;
    waitForLayerPick(layerPick.revision);
    evalFrame(fid, "__laneSelectPath", layerPick.selector, layerPick.revision, Boolean(layerPick.additive));
  };
  const selectLayer = (fid: string, selector: string, additive = false) => {
    finishActiveInlineEdit(true); setSingleSelectedRef(null);
    if (additive && activeFrameId() === fid && webViewRefs[fid]) { evalFrame(fid, "__laneSelectPath", selector, canvasSelectionRevision(), true); return; }
    layerPick = { frameId: fid, selector, revision: beginLayerSelection(fid), additive: false };
    if (!webViewRefs[fid]) waitForLayerPick(layerPick.revision);
    sendLayerPick(fid);
  };
  const pickCanvasElementAt = (fid: string, x: number, y: number, edit = false, additive = false) => {
    if (!edit) finishActiveInlineEdit(true);
    setSingleSelectedRef(null);
    if (!webViewRefs[fid] || isTurnBusy()) { setActiveFrameId(fid); return; }
    const rx = Number(x.toFixed(1)), ry = Number(y.toFixed(1));
    if (additive && !edit && activeFrameId() === fid) { evalFrame(fid, "__lanePickAt", rx, ry, canvasSelectionRevision(), true); return; }
    const rev = beginLayerSelection(fid); waitForLayerPick(rev);
    evalFrame(fid, edit ? "__laneDblClickAt" : "__lanePickAt", rx, ry, rev);
    if (edit) focusFrameWebView(fid);
  };

  effect(() => { if (foreground()) { const rev = canvasSelectionRevision(); for (const fid of Object.keys(webViewRefs)) evalFrame(fid, "__laneClearSelection", rev); } });
  // Bug #1 fix: focus active WKWebView ONLY during real DOM inline editing (never UI <Input> focus).
  effect(() => {
    if (!foreground() || !isDomInlineEditing()) return;
    const fid = activeFrameId();
    if (!fid) return;
    const focusNow = () => { if (untracked(isDomInlineEditing) && untracked(activeFrameId) === fid) { focusFrameWebView(fid); evalFrame(fid, "__laneFocusInlineEdit"); } };
    focusNow();
    const raf = requestAnimationFrame(focusNow), timer = setTimeout(focusNow, 60);
    onCleanup(() => { cancelAnimationFrame(raf); clearTimeout(timer); });
  });

  const commitInlineRename = (kind: "rename-frame" | "rename-page", id: string) => {
    const e = untracked(inlineEdit);
    if (e.kind === kind && ((e.kind === "rename-frame" && e.frameId === id) || (e.kind === "rename-page" && e.pageId === id))) {
      const next = e.draft.trim();
      if (next) { if (kind === "rename-frame") updateFrame(props.slug, id, { title: next }); else renameCanvasPage(props.slug, id, next); }
      inlineEdit.set({ kind: "none" });
    }
    setUiInputFocused(false);
  };
  const dismissTransientUi = () => {
    if (activePopover().kind === "tree-menu") activePopover.set({ kind: "none" });
    const e = untracked(inlineEdit);
    if (e.kind === "rename-frame") commitInlineRename("rename-frame", e.frameId);
  };
  const previewReferenceFullSize = (ref: CanvasReference) => {
    const src = referenceAssetUrl(props.slug, ref.src);
    if (src) openReferencePreview({ id: ref.id, title: ref.title, src, app: ref.app ?? undefined, onAttachPrompt: () => queueComposerInsert(`@ref:${ref.id} (${ref.title}) `) });
  };

  let guideFramesRef: () => DesignFrame[] = pageFrames;
  const pointer: CanvasPointerController = createCanvasPointer({
    slug: props.slug, camera, webViewRefs, mirrorVectorStage: (fid, js) => stageSlot.current?.mirrorJs(fid, js),
    isTurnBusy, useMetalCanvas, currentTool: currentCanvasTool, isSpaceHeld, isChromeOn: isDeviceChromeEnabled,
    activeFrameId, selectedFrameIds, selectedFrameIdSet, selectedRefIds, selectedRefIdSet,
    setSelectedRefIds: (ids) => selectedRefIds.set(ids), toggleRefInSelection,
    framesById, pageFrames, renderablePageFrames: () => guideFramesRef(), visiblePageReferences, visibleRefById,
    clearPickedElement, finishActiveInlineEdit, isDomInlineEditing, focusFrameWebView, pickCanvasElementAt, previewReferenceFullSize,
    startRenameFrame: (f) => inlineEdit.set({ kind: "rename-frame", frameId: f.id, draft: f.title }),
    isRenamingFrame: (fid) => renamingFrameId() === fid, dismissTransientUi,
  });

  const stage = createCanvasVectorStage({
    slug: props.slug, camera, webViewRefs, foreground, retainWarm: () => (useMetalCanvas() ? foreground() : retainWarm()), isRustSource, useMetalCanvas, activePageId, currentTool: currentCanvasTool,
    activeFrameId, selectedFrameIds, selectedFrameIdSet, workingFrameIdSet, pageFrames, canvasRaceLayouts,
    isDraggingAny: () => { const k = pointer.visual().kind; return k === "frame-drag" || k === "race-drag" || k === "ref-drag" || k === "ref-resize"; },
    clearHoverIfActive: () => pointer.clearHoverIfActive(),
  });
  stageSlot.current = stage;

  const frameIndex = createCanvasFrameIndex<DesignFrame>([], (f) => ({ width: f.width, height: f.height }));
  let idxFrames: readonly DesignFrame[] | undefined, idxChrome: boolean | undefined;
  const collectActiveFrameIds = (): Set<string> => {
    const retained = new Set<string>(stage.liveFrameIds()), sel = selectedFrameIds(), vis = pointer.visual();
    const metal = useMetalCanvas();
    if (!metal && sel.length <= 12) for (const id of sel) retained.add(id);
    const singleActiveId = metal && sel.length > 1 ? null : activeFrameId();
    for (const id of [singleActiveId, renamingFrameId(), vis.kind === "frame-drag" ? vis.frameId : null, pendingCommentPin()?.frameId]) {
      if (id) retained.add(id);
    }
    for (const id of pointer.draggedFrameIdSet()) retained.add(id);
    for (const id of pinnedCommentsByFrameId().keys()) retained.add(id);
    if (isTurnBusy()) for (const id of activeWorkingFrameIds(props.slug)) retained.add(id);
    return retained;
  };
  const renderablePageFrames = computed<DesignFrame[]>((prev) => {
    const frames = pageFrames();
    if (useMetalCanvas() && frames.length > METAL_EAGER_FRAME_LIMIT) {
      const retained = collectActiveFrameIds();
      const next = frames.filter((f) => {
        if (retained.has(f.id)) return true;
        const copy = copiedFramePresentations.get(f);
        return Boolean(copy && !copy.presented());
      });
      return sameListRef(prev, next);
    }
    if (frames.length <= STATIC_MOUNT_LIMIT) return frames;
    const chrome = isDeviceChromeEnabled();
    if (frames !== idxFrames || chrome !== idxChrome) {
      frameIndex.update(frames, (f) => { const o = chromeOffsets(f, chrome); return { width: f.width + o.padLeft + o.padRight, height: f.height + o.padTop + o.padBottom }; });
      idxFrames = frames; idxChrome = chrome;
    }
    return frameIndex(camera.liveTileCamera(), collectActiveFrameIds());
  });
  const guideCandidateFrames = computed<DesignFrame[]>((prev) => {
    const frames = pageFrames();
    if (!useMetalCanvas() || frames.length <= METAL_EAGER_FRAME_LIMIT) return renderablePageFrames();
    const cam = camera.viewportCamera();
    const next = frames.filter((f) => isFrameInPaddedViewport(f, cam, 0.5));
    return sameListRef(prev, next);
  });
  guideFramesRef = guideCandidateFrames;

  const activeSingleCursorFrameId = computed<string | null>(() => {
    const frames = pageFrames();
    const working = workingFrameIdSet();
    let bestWorkingId: string | null = null;
    let bestWorkingTs = -1;
    for (const f of frames) {
      if (!working.has(f.id) || squadPlayerForFrame(props.slug, f.id)) continue;
      const targets = visibleCursorTargetsForFrame(props.slug, f.id, true);
      let latest = 0;
      for (const t of targets) if (t.updatedAt > latest) latest = t.updatedAt;
      if (latest > bestWorkingTs || (bestWorkingId === null && latest === 0)) {
        bestWorkingTs = latest;
        bestWorkingId = f.id;
      }
    }
    if (bestWorkingId) return bestWorkingId;
    let bestUpdatedId: string | null = null;
    let bestUpdatedTs = -1;
    for (const f of frames) {
      if (squadPlayerForFrame(props.slug, f.id)) continue;
      const updated = visibleCursorTargetsForFrame(props.slug, f.id, false);
      if (updated.length === 0) continue;
      let latest = 0;
      for (const t of updated) if (t.updatedAt > latest) latest = t.updatedAt;
      if (latest > bestUpdatedTs) { bestUpdatedTs = latest; bestUpdatedId = f.id; }
    }
    return bestUpdatedId;
  });

  const isRefKept = (ref: CanvasReference, includeResize: boolean) => {
    const vis = pointer.visual(), sel = selectedRefIdSet();
    if (vis.kind === "ref-drag" && vis.refId === ref.id) return true;
    if (includeResize && vis.kind === "ref-resize" && vis.preview.id === ref.id) return true;
    return sel.size <= 12 ? sel.has(ref.id) : ref.id === selectedRefId();
  };
  const renderablePageReferences = computed<CanvasReference[]>((prev) => {
    const refs = visiblePageReferences();
    if (refs.length === 0) return refs;
    const cam = camera.viewportCamera();
    return sameListRef(prev, refs.filter((r) => isRefKept(r, true) || isFrameInPaddedViewport(r, cam)));
  });
  const visibleHeaderReferences = computed<CanvasReference[]>((prev) => {
    const refs = renderablePageReferences();
    if (refs.length === 0) return refs;
    const z = camera.viewportCamera().zoom;
    return sameListRef(prev, refs.filter((r) => isRefKept(r, false) || r.width * z >= 24));
  });
  const visibleHeaderFrames = computed<DesignFrame[]>((prev) => {
    const sourceFrames = useMetalCanvas() && pageFrames().length > METAL_EAGER_FRAME_LIMIT ? pageFrames() : renderablePageFrames();
    return sameListRef(
      prev,
      selectVisibleHeaderFrames(
        sourceFrames,
        camera.viewportCamera(),
        isDeviceChromeEnabled(),
        selectedFrameIdSet(),
        workingFrameIdSet(),
        renamingFrameId(),
        activeFrameId(),
      ),
    );
  });

  const referenceBounds = (ref: CanvasReference) => { const v = pointer.visual(); return v.kind === "ref-resize" && v.preview.id === ref.id ? v.preview : ref; };
  const referenceImageSize = (ref: CanvasReference) => { const img = refImageSizes()[ref.id]; return img?.src === ref.src ? img.size : undefined; };
  const resizeReferenceToActualSize = (ref: CanvasReference) => { const sz = referenceImageSize(ref); if (sz && !ref.locked && !isTurnBusy()) updateCanvasReference(props.slug, ref.id, sz); };
  const focusReferenceOnCanvas = (ref: CanvasReference) => { clearPickedElement(); setActiveFrameId(null); setActiveCommentId(null); setSingleSelectedRef(ref.id); camera.focusRectOnCanvas(referenceBounds(ref)); };

  effect(() => {
    if (!foreground() || !isTurnBusy()) return;
    pointer.cancelForBusyAgent();
    const p = activePopover();
    if (p.kind === "canvas-preset" || p.kind === "sidebar-preset") activePopover.set({ kind: "none" });
    else if (p.kind === "page-menu" && p.actionPageId) activePopover.set({ kind: "page-menu", actionPageId: null });
    if (inlineEdit().kind !== "none") { inlineEdit.set({ kind: "none" }); setUiInputFocused(false); }
  });

  const modalCoversCanvas = computed(() =>
    isSettingsOpen() ||
    isCommandPaletteOpen() ||
    isRaceBoardOpen() ||
    isCompareModalOpen() ||
    exportDialog.open() ||
    importDialog.open() ||
    Boolean(activeReferencePreview()),
  );
  const frameWebViewConfig = () => ({
    allowScroll: currentCanvasTool() === "play",
    pick: currentCanvasTool() === "select" && !isTurnBusy(),
    theme: colorScheme(),
    pauseMotion: !foreground() || modalCoversCanvas() || (!useMetalCanvas() && currentCanvasTool() !== "play"),
  });
  effect(() => { const cfg = frameWebViewConfig(); for (const ref of Object.values(webViewRefs)) syncFrameWebViewConfig(ref, cfg); });

  const selectedOrActiveFrameIds = (): string[] => { const ids = selectedFrameIds(); if (ids.length > 0) return ids; const a = activeFrameId(); return a ? [a] : []; };
  const pickedTargetArg = (picked = pickedElements()) => (picked.length > 1 ? picked.map((p) => p.selector) : picked[0]?.selector);
  const deleteCanvasElement = (id: string, selector: string, selectors?: string[]) => {
    if (selectors && selectors.length > 1) {
      if (webViewRefs[id]) { evalFrame(id, "__laneDeletePaths", selectors); return; }
      for (const s of selectors) deletePickedElement(props.slug, id, s);
      return;
    }
    const remove = liveElementDeletes.get(id);
    if (remove) remove(selector); else deletePickedElement(props.slug, id, selector);
  };
  const copySelectedElement = (cut = false) => {
    const fid = activeFrameId(), arg = pickedTargetArg();
    if (arg && fid && !(cut && selectedFrame()?.locked)) evalFrame(fid, "__laneCopyPath", arg, cut);
  };
  const deleteSelectedElement = (selector: string) => {
    const id = activeFrameId(), picked = pickedElements(), first = picked[0];
    if (!id || !first) return;
    if (picked.length > 1 && picked.some((p) => p.selector === selector)) deleteCanvasElement(id, first.selector, picked.map((p) => p.selector));
    else if (first.selector === selector) deleteCanvasElement(id, selector);
  };
  const deleteCanvasSelection = () => {
    if (isTurnBusy() || isResolvingLayerSelection()) return;
    const picked = currentPickedElement();
    if (picked) { deleteSelectedElement(picked.selector); return; }
    const refs = visibleRefById(), frames = framesById(), pid = activePageId();
    const unlockedRefs = selectedRefIds().filter((id) => { const r = refs.get(id); return Boolean(r && !r.locked); });
    const unlockedFrames = selectedOrActiveFrameIds().filter((id) => { const f = frames.get(id); return Boolean(f && f.page === pid && !f.locked); });
    if (unlockedRefs.length > 0) { for (const id of unlockedRefs) removeCanvasReference(props.slug, id); selectedRefIds.set([]); }
    if (unlockedFrames.length > 1) deleteFrames(props.slug, unlockedFrames);
    else if (unlockedFrames[0]) deleteFrame(props.slug, unlockedFrames[0]);
  };
  const handlePaste = () => {
    if (isTurnBusy()) return;
    const clip = canvasClipboard();
    if (clip?.kind === "element") {
      const f = selectedFrame();
      if (f && !f.locked && clip.sourceSlug === props.slug) evalFrame(f.id, "__lanePasteElement", clip.html, currentPickedElement()?.selector ?? null);
      return;
    }
    if (!hasFrameClipboard()) return;
    const cursor = lastEmptyPagePos ? (() => { const vp = camera.viewportPoint(lastEmptyPagePos); return { x: camera.screenToDocX(vp.x), y: camera.screenToDocY(vp.y) }; })() : null;
    pasteFramesFromClipboard(props.slug, activePageId(), cursor);
  };
  const handleDuplicate = () => {
    if (isTurnBusy()) return;
    const fid = activeFrameId(), arg = pickedTargetArg();
    if (arg && fid && webViewRefs[fid]) { evalFrame(fid, "__laneDuplicatePath", arg); return; }
    const ids = selectedOrActiveFrameIds();
    if (ids.length === 0) return;
    const created = duplicateFrames(props.slug, ids);
    if (created.length === 0) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const f of created) {
      minX = Math.min(minX, f.x); minY = Math.min(minY, f.y);
      maxX = Math.max(maxX, f.x + f.width); maxY = Math.max(maxY, f.y + f.height);
    }
    camera.revealRectOnCanvas({ x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) });
  };
  const nudgeSelection = (dx: number, dy: number) => {
    if (isTurnBusy()) return;
    const ids = selectedFrameIds();
    if (ids.length > 1) { moveFramesByDelta(props.slug, ids, dx, dy); return; }
    const f = selectedFrame();
    if (f && !f.locked) updateFrame(props.slug, f.id, { x: Math.round(f.x + dx), y: Math.round(f.y + dy) }, true);
  };

  // 4-layer deterministic Escape: Modals -> InlineEdit/Popovers -> CommentPins/Tools -> DOM edit/Selection
  const dismissModalLayer = () => {
    if (importDialog.open()) { importDialog.close(); return true; }
    if (exportDialog.open()) { exportDialog.close(); return true; }
    if (isSettingsOpen()) { closeSettingsDialog(); return true; }
    if (activeReferencePreview()) { closeReferencePreview(); return true; }
    if (isRaceBoardOpen()) { closeRaceBoard(); return true; }
    if (isCompareModalOpen()) { closeCompareModal(); return true; }
    return false;
  };
  const handleEscape = () => {
    if (dismissModalLayer()) return;
    if (inlineEdit().kind !== "none") { inlineEdit.set({ kind: "none" }); setUiInputFocused(false); return; }
    if (activePopover().kind !== "none") { activePopover.set({ kind: "none" }); return; }
    if (pendingCommentPin()) { setPendingCommentPin(null); setUiInputFocused(false); return; }
    if (activeCommentId()) { setActiveCommentId(null); return; }
    if (currentCanvasTool() === "play" || currentCanvasTool() === "comment") { setCanvasTool("select"); return; }
    if (isDomInlineEditing()) { finishActiveInlineEdit(false); camera.focusViewport(); return; }
    clearPickedElement();
  };

  effect(() => {
    if (!foreground()) { clearActiveChatTextSelection(); return; }
    try {
      const unbindEsc = keymap.bind({ escape: handleEscape }, { when: "always" });
      const unbind = keymap.bind({
        v: () => setCanvasTool("select"), h: () => setCanvasTool("hand"), c: () => setCanvasTool("comment"), p: () => setCanvasTool("play"),
        "shift+1": () => camera.fitCanvasToFrames(),
        ...(stage.perfReportEnabled ? {
          "alt+shift+1": () => stage.runPerfGesture("pan", "pan", 150, 18),
          "alt+shift+2": () => stage.runPerfGesture("pinch-rt", "pinch-rt", 180, 0.025),
          "alt+shift+3": () => stage.runPerfGesture("pinch-in", "pinch-in", 200, 0.024),
          "alt+shift+4": () => stage.runPerfGesture("pinch-overview", "pinch-rt", 120, 0.042, [0.62, 0.58]),
        } : {}),
        "mod+c": () => {
          const chatText = activeChatTextSelection();
          if (chatText) {
            try { void Clipboard.writeText(chatText); } catch {}
            return;
          }
          if (currentPickedElement()) { copySelectedElement(); return; }
          const ids = selectedOrActiveFrameIds();
          if (ids.length > 0) copyFramesToClipboard(props.slug, ids);
        },
        "mod+x": () => { if (isTurnBusy()) return; if (currentPickedElement()) { copySelectedElement(true); return; } const ids = selectedOrActiveFrameIds(); if (ids.length > 0) cutFramesToClipboard(props.slug, ids); },
        "mod+v": handlePaste, "mod+d": handleDuplicate, backspace: deleteCanvasSelection, delete: deleteCanvasSelection,
        left: () => nudgeSelection(-1, 0), right: () => nudgeSelection(1, 0), up: () => nudgeSelection(0, -1), down: () => nudgeSelection(0, 1),
        "shift+left": () => nudgeSelection(-10, 0), "shift+right": () => nudgeSelection(10, 0), "shift+up": () => nudgeSelection(0, -10), "shift+down": () => nudgeSelection(0, 10),
        "mod+0": () => camera.handleSetZoom(1.0), plus: () => camera.handleStepZoom(10), "mod+plus": () => camera.handleStepZoom(10),
        minus: () => camera.handleStepZoom(-10), "mod+minus": () => camera.handleStepZoom(-10),
        "mod+z": () => undoProject(props.slug), "mod+shift+z": () => redoProject(props.slug),
      }, { when: "notEditing" });
      onCleanup(() => { unbindEsc(); unbind(); });
    } catch (err) { console.warn("Could not register workspace shortcuts", err); }
  });

  const actionHost = (): CanvasActionHost => ({
    slug: props.slug, agentWorking: isTurnBusy(), focusFrame: camera.focusFrameOnCanvas, focusReference: focusReferenceOnCanvas,
    previewReference: previewReferenceFullSize, referenceImageSize, resizeReferenceActualSize: resizeReferenceToActualSize, fitCanvas: camera.fitCanvasToFrames,
    pasteElementIntoFrame: (f) => {
      const clip = canvasClipboard();
      if (!isTurnBusy() && clip?.kind === "element" && clip.sourceSlug === props.slug && !f.locked) { setActiveFrameId(f.id); evalFrame(f.id, "__lanePasteElement", clip.html, null); }
    },
  });
  const showFrameMenu = (f: DesignFrame, pos: Point) => popupCanvasMenu(buildFrameActions(f, actionHost()), pos);
  const showRefMenu = (r: CanvasReference, pos: Point) => popupCanvasMenu(buildReferenceActions(r, actionHost()), pos);

  const canvasFileDragOver = signal(false);
  effect(() => {
    if (!foreground()) { canvasFileDragOver.set(false); return; }
    if (isTurnBusy()) canvasFileDragOver.set(false);
    // Keep WKWebViews inside canvas-viewport unregistered from AppKit drag destinations.
    void renderablePageFrames();
    void stage.visibleCanvasRaceLayouts();
    nativePrepareCanvasFileDrops();
  });

  const handleCanvasFileDrop: NonNullable<ViewProps["onFileDrop"]> = async (e) => {
    canvasFileDragOver.set(false);
    const slug = props.slug;
    if (isAgentBusy(slug)) return;
    camera.refreshViewportOrigin();
    const paths = Array.from(new Set(e.uris.map(canvasReferenceDropPath).filter((p): p is string => Boolean(p))));
    const pathNames = new Set(paths.map((p) => basenamePath(p).toLowerCase()));
    const files = e.files.flatMap(({ file, name, type }) =>
      file && isReferenceImageFile(name, type) && !pathNames.has(name.toLowerCase()) ? [file] : [],
    );
    if (!paths.length && !files.length) {
      showToast(e.files.some((f) => f.status === "tooLarge") ? "The image is too large to import." : "Drop a PNG, JPEG, WebP, AVIF, or SVG to add a reference.", "error");
      return;
    }
    const page = activePageId();
    const origin = resolveDropOrigin(camera, e.pagePosition, [...pageFrames(), ...visiblePageReferences()]);
    const placer = createMultiDropPlacer(origin);
    for (const path of paths) {
      const pos = placer.nextPosition();
      if (projectBySlug(slug)?.source === "rust") {
        const imported = importCanvasReferenceFile(slug, path, page, pos.x, pos.y);
        if (imported) placer.commitPlaced(imported);
        continue;
      }
      try {
        const imported = await importCanvasReferenceImage(slug, new File([await readFile(path)], basenamePath(path) || "Reference.png"), page, pos.x, pos.y);
        if (imported) placer.commitPlaced(imported);
      } catch (err) {
        if (!isAgentBusy(slug)) showToast(`Import failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
    for (const file of files) {
      const pos = placer.nextPosition();
      const imported = await importCanvasReferenceImage(slug, file, page, pos.x, pos.y);
      if (imported) placer.commitPlaced(imported);
    }
  };

  const submitComment = () => {
    const pin = pendingCommentPin(), target = pin?.frameId ?? (pin ? `page:${pin.pageId}` : selectedFrame()?.id);
    if (!target) return;
    const created = addComment(props.slug, target, commentDraft(), pin ? { x: pin.x, y: pin.y } : null);
    commentDraft.set(""); setUiInputFocused(false);
    if (created) setActiveCommentId(created.id);
    if (pin) setPendingCommentPin(null);
  };
  const addPresetFrame = (spec: DevicePresetSpec) => {
    if (isTurnBusy()) return;
    const created = addFrame(props.slug, activePageId(), { title: spec.label, device: spec.device, profile: spec.id, width: spec.width, height: spec.height });
    activePopover.set({ kind: "none" });
    if (created) camera.focusFrameOnCanvas(created);
  };
  const handleSidebarMove = (e: { pagePosition: { x: number; y?: number }; pressedButton?: string | null }) => {
    if (e.pressedButton === null) { pointer.onUp(); return; }
    if (typeof e.pagePosition.y === "number") pointer.onMove({ x: e.pagePosition.x, y: e.pagePosition.y });
  };
  const viewportCursor = () => {
    const v = pointer.visual();
    if (camera.isDragging() || v.kind === "frame-drag" || v.kind === "ref-drag") return "grabbing";
    if (currentCanvasTool() === "hand") return "grab";
    return currentCanvasTool() === "comment" ? "crosshair" : "default";
  };
  const isRefDragged = (r: CanvasReference) => { const v = pointer.visual(); return v.kind === "ref-drag" && (v.refId === r.id || (!r.locked && selectedRefIds().length > 1 && selectedRefIdSet().has(r.id))); };
  const refImgUrl = (r: CanvasReference) => { const s = referenceAssetUrl(props.slug, r.src); return failedRefImages()[r.id] === s ? null : s; };
  const resizingSide = () => { const v = pointer.visual(); return v.kind === "sidebar-resize" ? v.side : null; };
  const isRustReady = () => !isRustSource() || camera.initialCameraReady();
  const hitPassiveCanvasFrame = (pagePosition: Point) => {
    if (!useMetalCanvas()) return null;
    const pt = camera.viewportPoint(pagePosition);
    const docX = camera.screenToDocX(pt.x), docY = camera.screenToDocY(pt.y);
    const hit = hitTestPageFrame(pageFrames(), isDeviceChromeEnabled(), docX, docY);
    if (!hit) return null;
    const off = chromeOffsets(hit, isDeviceChromeEnabled());
    return { frame: hit, local: { x: docX - hit.x - off.padLeft, y: docY - hit.y - off.padTop } };
  };

  return (
    <NavPage animation={isDesktopOs() ? "none" : "default"} title={project()?.name ?? "Workspace"}>
      <View
        class="flex-1 min-h-0 overflow-hidden relative bg-canvas"
        onTouchMove={(e) => pointer.onMove({ x: e.pageX, y: e.pageY })} onTouchEnd={() => pointer.onUp()} onTouchCancel={() => pointer.onUp()}
        onMouseMove={(e) => { if (e.pressedButton === null) { pointer.onUp(); return; } pointer.onMove(e.pagePosition); }}
        onMouseUp={() => pointer.onUp()} onMouseLeave={(e) => { if (e.pressedButton === null) pointer.onUp(); }}
        onLayout={(e) => { const w = Math.round(e.bounds.size.width); if (w > 0 && w !== workspaceWidth()) workspaceWidth.set(w); }}
      >
        <If when={currentCanvasTool() !== "play"}>
          <WorkspaceHeader
            slug={props.slug} leftWidth={effectiveLeftWidth()}
            onOpenImport={() => { exportDialog.close(); importDialog.show("figma"); }}
            onOpenExportHtml={() => { importDialog.close(); exportDialog.show(); }}
            pageControl={
              <WorkspacePageMenu
                slug={props.slug} pages={() => project()?.pages ?? []} allFrames={() => project()?.frames ?? []}
                activePageId={activePageId} isTurnBusy={isTurnBusy} popover={activePopover} inlineEdit={inlineEdit}
                onCommitPageRename={(id) => commitInlineRename("rename-page", id)} camera={camera}
              />
            }
            onDismissOverlays={() => { const k = activePopover().kind; if (k === "model-picker" || k === "squad-picker") activePopover.set({ kind: "none" }); }}
          />
        </If>

        <View class="relative flex-1 min-h-0 flex-row overflow-hidden" onMouseMove={handleSidebarMove} onMouseUp={() => pointer.onUp()} onMouseLeave={() => pointer.endSidebarResizeOnly()}>
          <If when={isLeftSidebarOpen()}>
            <View testID="left-sidebar" class="shrink-0 min-h-0 z-30" style={{ width: effectiveLeftWidth() }}>
              <ChatDrawer
                slug={props.slug} docked active={foreground()}
                modelPickerOpen={activePopover().kind === "model-picker"} onModelPickerOpenChange={(o) => setSimplePopover("model-picker", o)}
                squadPickerOpen={activePopover().kind === "squad-picker"} onSquadPickerOpenChange={(o) => setSimplePopover("squad-picker", o)}
              />
            </View>
            <SidebarResizeHandle
              side="left" offset={effectiveLeftWidth()} resizing={resizingSide() === "left"}
              onStart={(x) => pointer.startSidebarResize("left", x, effectiveLeftWidth())} onMove={handleSidebarMove} onEnd={() => pointer.onUp()}
            />
          </If>

          <View class="flex-1 min-w-0 min-h-0">
            <View
              ref={camera.setViewportRef} testID="canvas-viewport" focusable
              class="flex-1 min-w-0 min-h-0 overflow-hidden relative bg-canvas"
              onFileDragEnter={() => { if (isTurnBusy()) return; camera.refreshViewportOrigin(); canvasFileDragOver.set(true); }}
              onFileDragLeave={() => canvasFileDragOver.set(false)}
              onFileDrop={handleCanvasFileDrop} style={{ cursor: viewportCursor() }}
              onPinch={camera.onViewportPinch} onLayout={camera.onViewportLayout} onWheel={camera.onViewportWheel}
              onPressDown={(e) => {
                if (e.pagePosition.x !== lastBackdropX || e.pagePosition.y !== lastBackdropY) lastEmptyPagePos = null;
                camera.refreshViewportOrigin();
                if (currentCanvasTool() === "hand") camera.startCameraDrag(e.pagePosition);
              }}
              onTouchMove={!isInlineEditing() && (currentCanvasTool() === "hand" || isSpaceHeld()) ? undefined : (e) => { pointer.onMove({ x: e.pageX, y: e.pageY }); }}
              onMouseMove={(e) => {
                if (e.pagePosition.x !== lastBackdropX || e.pagePosition.y !== lastBackdropY) lastEmptyPagePos = null;
                if (e.pressedButton === null && pointer.isCanvasDragActive()) { pointer.onUp(); return; }
                if (pointer.onMove(e.pagePosition)) return;
                if (camera.isCameraDragActive() || e.pressedButton === "middle") camera.moveViewportCameraDrag(e.pagePosition, currentCanvasTool() === "hand", e.pressedButton === "middle");
              }}
              onMouseUp={() => { pointer.onUp({ fromViewport: true, triggerClick: true }); camera.endViewportCameraDrag(); }}
              onMouseLeave={() => { lastEmptyPagePos = null; lastBackdropX = Number.NaN; lastBackdropY = Number.NaN; if (!pointer.isCanvasDragActive()) camera.endViewportCameraDrag(); }}
            >
              <View
                testID="canvas-backdrop" accessibilityLabel="Canvas backdrop" focusable={false} class="absolute inset-0"
                onMouseMove={(e) => { lastBackdropX = e.pagePosition.x; lastBackdropY = e.pagePosition.y; lastEmptyPagePos = { x: e.pagePosition.x, y: e.pagePosition.y }; }}
                onContextMenu={(e) => {
                  const hit = hitPassiveCanvasFrame(e.pagePosition);
                  if (hit) showFrameMenu(hit.frame, e.pagePosition);
                }}
                onPress={() => {
                  const hitId = lastBackdropHitFrameId;
                  lastBackdropHitFrameId = null;
                  if (pointer.wasRecentDrag(140)) return;
                  setSingleSelectedRef(null);
                  if (hitId) {
                    if (!pointer.wasRecentAdditivePress(240)) setActiveFrameId(hitId);
                    return;
                  }
                  if (currentCanvasTool() === "select") camera.focusViewport();
                  dismissTransientUi();
                  if (currentCanvasTool() !== "hand" && currentCanvasTool() !== "comment" && !isSpaceHeld() && pointer.visual().kind !== "marquee") {
                    clearPickedElement(); setActiveFrameId(null); setActiveCommentId(null); setUiInputFocused(false);
                  }
                }}
                onPressDown={(e) => {
                  dismissTransientUi();
                  lastBackdropHitFrameId = null;
                  camera.refreshViewportOrigin();
                  const hit = hitPassiveCanvasFrame(e.pagePosition);
                  if (currentCanvasTool() === "comment") {
                    setActiveCommentId(null);
                    if (hit) {
                      setActiveFrameId(hit.frame.id);
                      setPendingCommentPin({
                        frameId: hit.frame.id,
                        pageId: activePageId(),
                        x: Math.round(Math.max(0, Math.min(1, hit.local.x / Math.max(1, hit.frame.width))) * 10000) / 10000,
                        y: Math.round(Math.max(0, Math.min(1, hit.local.y / Math.max(1, hit.frame.height))) * 10000) / 10000,
                      });
                    } else {
                      const pt = camera.viewportPoint(e.pagePosition);
                      setPendingCommentPin({ frameId: null, pageId: activePageId(), x: Math.round(camera.screenToDocX(pt.x)), y: Math.round(camera.screenToDocY(pt.y)) });
                    }
                  } else if (currentCanvasTool() !== "hand" && !isSpaceHeld()) {
                    if (hit) {
                      lastBackdropHitFrameId = hit.frame.id;
                      stage.wakeLiveWebView(hit.frame.id);
                      pointer.startFrameSurfacePressDown(hit.frame, e.pagePosition, hit.local, e.modifiers);
                    } else {
                      camera.focusViewport(); clearPickedElement(); setActiveFrameId(null); setActiveCommentId(null); setUiInputFocused(false);
                      pointer.startBackdropMarquee(e.pagePosition);
                    }
                  }
                }}
              />

              <View testID={`metal-canvas-host-${props.slug}`} class="absolute inset-0 pointer-events-none" style={{ pointerEvents: "none" }} />

              <If when={useMetalCanvas() && isRustReady()}>
                <NativeCanvasSurface
                  slug={props.slug}
                  hostTestId={`metal-canvas-host-${props.slug}`}
                  camera={camera}
                  active={() => foreground() && currentCanvasTool() !== "play"}
                  frames={pageFrames}
                  raceLayouts={stage.visibleCanvasRaceLayouts}
                  totalRaceCount={() => canvasRaceLayouts().length}
                  references={visiblePageReferences}
                  referenceBounds={referenceBounds}
                  draggedRefIdSet={() => {
                    const v = pointer.visual();
                    if (v.kind !== "ref-drag") return EMPTY_SET;
                    return selectedRefIds().length > 1 && selectedRefIdSet().has(v.refId) ? selectedRefIdSet() : new Set([v.refId]);
                  }}
                  selectedFrameIdSet={selectedFrameIdSet}
                  workingFrameIdSet={workingFrameIdSet}
                  draggedFrameIdSet={pointer.draggedFrameIdSet}
                  draggedRaceId={() => { const v = pointer.visual(); return v.kind === "race-drag" ? v.raceId : null; }}
                  renamingFrameId={renamingFrameId}
                  isTurnBusy={isTurnBusy}
                />
              </If>

              <If when={useMetalCanvas()}>
                <View testID={stage.vectorStageId} class="absolute inset-0 pointer-events-none" style={{ pointerEvents: "none" }} />
              </If>

              <View
                testID="canvas-world" class="absolute left-0 top-0 origin-top-left"
                style={{ width: camera.worldSize().width, height: camera.worldSize().height, pointerEvents: camera.isDragging() || pointer.visual().kind === "marquee" ? "none" : "box-none", transform: [{ translateX: camera.panXAnim }, { translateY: camera.panYAnim }, { scale: camera.zoomAnim }] }}
              >
                <Each of={isRustReady() ? renderablePageFrames() : []} key={(f) => f.id}>
                  {(frame) => (
                    <CanvasFrameArtboard
                      slug={props.slug} frame={frame()} camera={camera} pointer={pointer} stage={stage}
                      foreground={foreground} isRustSource={isRustSource} sampleWebViewAvailable={sampleWebViewAvailable}
                      metalBackdrop={useMetalCanvas} suppressLiveWebViews={suppressLiveWebViews}
                      onWebViewRuntimeUnavailable={() => webView2Unavailable.set(true)}
                      currentTool={currentCanvasTool} activePageId={activePageId} activeFrameId={activeFrameId}
                      isTurnBusy={isTurnBusy} isSelected={() => selectedFrameIdSet().has(frame().id)}
                      isWorking={() => workingFrameIdSet().has(frame().id)}
                      framesById={framesById} comments={() => pinnedCommentsByFrameId().get(frame().id) ?? []}
                      webViewRefs={webViewRefs} liveElementDeletes={liveElementDeletes} frameWebViewConfig={frameWebViewConfig}
                      onSendLayerPick={sendLayerPick} onDeleteElement={deleteCanvasElement} onDeleteFrame={deleteCanvasSelection} onContextMenu={showFrameMenu}
                      onUndo={() => undoProject(props.slug)} onRedo={() => redoProject(props.slug)} onDuplicate={handleDuplicate} onInlineEditEnd={camera.focusViewport}
                    />
                  )}
                </Each>
                <If when={showGhostBuildingFrame()}>
                  <GhostBuildingArtboard left={camera.docToWorldX(0)} top={camera.docToWorldY(0)} width={GHOST_W} height={GHOST_H} label={activeAgentLabel()} harness={activeAgentHarness()} phase={agentCanvasActivity()?.phase} action={agentCanvasActivity()?.action} invZoomAnim={camera.invZoomAnim} />
                </If>
                <CommentPinList pins={canvasPagePinnedComments()} camera={camera} activePageId={activePageId()} />
                <FrameMeasureGuideLayer guides={pointer.frameMeasureGuides} camera={camera} />
                <Each of={stage.visibleCanvasRaceLayouts()} key={(r) => r.race.raceId}>
                  {(row) => (
                    <CanvasRaceSectionArtboards
                      slug={props.slug} layout={row()} camera={camera} pointer={pointer} stage={stage}
                      foreground={foreground} isRustSource={isRustSource} metalBackdrop={useMetalCanvas}
                      suppressLiveWebViews={suppressLiveWebViews}
                      onWebViewRuntimeUnavailable={() => webView2Unavailable.set(true)}
                    />
                  )}
                </Each>
                <Each of={renderablePageReferences()} key={(r) => r.id}>
                  {(r) => (
                    <CanvasReferenceCard
                      refItem={r()} bounds={referenceBounds(r())} imgUrl={refImgUrl(r())} camera={camera} pointer={pointer}
                      isSelected={selectedRefIdSet().has(r().id)} isDragged={isRefDragged(r())} isTurnBusy={isTurnBusy()}
                      onImageSize={(id, src, size) => refImageSizes.update((s) => ({ ...s, [id]: { src, size } }))}
                      onImageError={(id, url) => failedRefImages.update((f) => ({ ...f, [id]: url }))} onContextMenu={showRefMenu}
                    />
                  )}
                </Each>
              </View>

              <If when={!useMetalCanvas()}>
                <View testID={stage.vectorStageId} class="absolute inset-0 pointer-events-none" style={{ pointerEvents: "none" }} />
              </If>

              <CanvasOverlayHeaders
                slug={props.slug} camera={camera} pointer={pointer} isTurnBusy={isTurnBusy} isRustReady={isRustReady}
                nativeFrameTitles={() => useMetalCanvas() && currentCanvasTool() !== "play"}
                nativeMetalBeam={useMetalCanvas}
                currentTool={currentCanvasTool} isSpaceHeld={isSpaceHeld} activeAgentLabel={activeAgentLabel}
                visibleHeaderFrames={visibleHeaderFrames} visibleHeaderReferences={visibleHeaderReferences}
                visibleCanvasRaceLayouts={stage.visibleCanvasRaceLayouts} totalRaceCount={() => canvasRaceLayouts().length}
                selectedFrameIdSet={selectedFrameIdSet} workingFrameIdSet={workingFrameIdSet}
                selectedRefIds={selectedRefIds} selectedRefIdSet={selectedRefIdSet} visibleRefById={visibleRefById}
                referenceBounds={referenceBounds} renamingFrameId={renamingFrameId} renameFrameDraft={renameFrameDraft}
                onRenameDraftChange={(draft) => { const id = renamingFrameId(); if (id) inlineEdit.set({ kind: "rename-frame", frameId: id, draft }); }}
                onCommitFrameRename={(id) => commitInlineRename("rename-frame", id)}
                showGhostBuildingFrame={showGhostBuildingFrame} ghostWidth={GHOST_W} ghostHeight={GHOST_H}
                onFrameContextMenu={showFrameMenu} onPreviewReference={previewReferenceFullSize} onClearPickedElement={clearPickedElement}
              />

              <View
                class="absolute left-0 top-0 origin-top-left pointer-events-none"
                style={{
                  width: camera.worldSize().width,
                  height: camera.worldSize().height,
                  pointerEvents: "none",
                  zIndex: 35,
                  transform: [{ translateX: camera.panXAnim }, { translateY: camera.panYAnim }, { scale: camera.zoomAnim }],
                }}
              >
                <CanvasAgentCursorLayer
                  slug={props.slug}
                  frames={() => (isRustReady() ? renderablePageFrames() : [])}
                  camera={camera}
                  pointer={pointer}
                  workingFrameIdSet={workingFrameIdSet}
                  activeSingleCursorFrameId={activeSingleCursorFrameId}
                  activeAgentLabel={activeAgentLabel}
                  activeAgentHarness={activeAgentHarness}
                  agentActivity={agentCanvasActivity}
                />
              </View>

              <If when={!isInlineEditing() && (currentCanvasTool() === "hand" || isSpaceHeld())}>
                <View
                  testID="canvas-hand-overlay" class="absolute inset-0" style={{ cursor: camera.isDragging() ? "grabbing" : "grab" }}
                  pan={{ x: camera.panXAnim, y: camera.panYAnim }} onPanStart={camera.onNativePanStart} onPanEnd={camera.onNativePanEnd}
                  onWheel={camera.onViewportWheel} onPinch={camera.onViewportPinch} onPressDown={camera.beginNativePanPress} onPressUp={camera.endNativePanPress}
                />
              </If>

              <CommentPopoverHost slug={props.slug} camera={camera} activePageId={activePageId} framesById={framesById} visiblePinnedComments={visibleCanvasPinnedComments} commentDraft={commentDraft} onSubmitComment={submitComment} agentBusy={isTurnBusy} />

              <If when={canvasFileDragOver() && !isTurnBusy()}>
                <View
                  testID="canvas-file-drop-indicator"
                  class={`absolute inset-3 z-40 items-center justify-center rounded-xl ${SQUIRCLE} border-2 border-dashed border-accent/60 bg-accent/6 pointer-events-none`}
                >
                  <View class="flex-row items-center gap-2 rounded-full border border-accent/30 bg-card/95 px-3.5 py-1.5 shadow-sm">
                    <UiIcon name="Image" size={14} tone="accent" />
                    <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Drop image to add reference</Text>
                  </View>
                </View>
              </If>

              <WindowsWebView2Banner
                visible={() => webView2Unavailable() && !webView2NoticeDismissed()}
                onDismiss={() => webView2NoticeDismissed.set(true)}
              />

              <If when={foreground()}>
                <CanvasBottomCapsule camera={camera} currentTool={currentCanvasTool} isTurnBusy={isTurnBusy} popover={activePopover} setSimplePopover={setSimplePopover} onAddPresetFrame={addPresetFrame} />
              </If>
            </View>
          </View>

          <WorkspaceInspectorPane
            slug={props.slug} visible={foreground() && isRightInspectorOpen() && !isCompareModalOpen()} agentWorking={isTurnBusy()}
            resize={{ active: resizingSide() === "right", onStart: (x) => pointer.startSidebarResize("right", x, rightInspectorWidth()), onMove: handleSidebarMove, onEnd: () => pointer.onUp() }}
            canvas={{ allPageFrames, allPageReferences, selectedFrame, selectedRefId, webViewRefs, mirrorFrameJs: stage.mirrorJs }}
            comments={{ pinnedWithNumber: pinnedCommentsWithNumber, draft: commentDraft, filter: commentFilter, onSubmit: submitComment }}
            popovers={{
              openTreeMenuId: () => { const p = activePopover(); return p.kind === "tree-menu" ? p.id : null; },
              setTreeMenuId: (id) => { if (id) activePopover.set({ kind: "tree-menu", id }); else if (activePopover().kind === "tree-menu") activePopover.set({ kind: "none" }); },
              presetOpen: () => activePopover().kind === "sidebar-preset",
              setPresetOpen: (o) => setSimplePopover("sidebar-preset", o),
            }}
            actions={{ ...actionHost(), selectLayer, clearPickedElement, copySelectedElement, deleteSelectedElement, frameContextMenu: showFrameMenu, referenceContextMenu: showRefMenu, addPresetFrame }}
          />
        </View>

        <WorkspaceOverlays
          slug={props.slug} foreground={foreground} leftWidth={effectiveLeftWidth}
          totalFrameCount={() => project()?.frames.length ?? 0}
          currentTool={currentCanvasTool} sampleWebViewAvailable={sampleWebViewAvailable}
          popover={activePopover} exportDialog={exportDialog} importDialog={importDialog} activePageId={activePageId} canvasRaceLayouts={canvasRaceLayouts} camera={camera}
        />
      </View>
    </NavPage>
  );
}
