import {
  batch, cleanup, computed, effect, List, reduceMotion, Scroll, signal, Text, token, untracked,
  View, type JSX, type ListRef, type Point, type ScrollRef, type Signal, type ViewRef, type WebViewRef,
} from "nsh";
import { Button } from "nsh/base";
import { nativeCommandKeyHeld, nativeShiftKeyHeld } from "../bridge/core";
import {
  activeCommentId, activeFrameId, activeInspectorTab, activePageId, addCanvasReference,
  addCommentReply, askAgentAboutComment, canvasSelectionRevision, commentsForProject,
  currentPickedElement, deleteComment, deleteCommentReply, editComment, expandedLayersForFrame,
  fixCommentsWithAgent, hasSelectedLayer, isCommentBeingFixed, isFrameTreeExpanded,
  isLayerExpanded, isResolvingLayerSelection, layersForFrame, pendingCommentPin, pickedElements,
  projectBySlug, rightInspectorWidth, selectedFrameIds, setActiveCommentId, setActiveFrameId,
  setActivePageId, setFrameStatus, setInspectorTab, setUiInputFocused, toggleCommentResolved,
  toggleFrameInSelection, toggleFrameTreeExpanded, toggleLayerExpanded, toggleRightInspector,
  updateFrame, updatePickedElementStyles,
} from "../store";
import type { CanvasReference, DesignComment, DesignFrame, FrameStatus, LayerKind, LayerNode } from "../types";
import {
  formatShortcut, isPrimaryModifier, UiButton, UiDivider, UiIcon, UiIconButton, UiInput, UiPillField,
  UiPopover, UiPropRow, UiSegmented, UiSelect, type IconName, type ModifierFlagsLike,
  SQUIRCLE,
} from "../ui";
import type { DevicePresetSpec } from "../ui/device-catalog";
import { glassStyle } from "../ui/glass";
import {
  buildFrameActions, buildReferenceActions, filterActionsForSurface,
  type CanvasActionEntry, type CanvasActionHost,
} from "./canvas-actions";
import { ColorTokenPopover } from "./ColorTokenPopover";
import { ComponentLibrarySection } from "./ComponentLibrarySection";
import { ElementInspector, FONT_FAMILY_PRESETS, primaryFontLabel, rgbToHex } from "./ElementInspector";
import { FramePresetMenu } from "./FramePresetMenu";
import { SidebarResizeHandle } from "./SidebarResizeHandle";
import { ThemePanel } from "./ThemePanel";

const EAGER_FRAME_ROW_LIMIT = 12;
const LAYER_PAGE_SIZE = 120;
const TREE_HEADER_OFFSET = 34;
const LAYER_ROW_HEIGHT = 28;
const LAYER_ROW_STEP = 30;
const LAYER_MORE_STEP = 26;
const EMPTY_LAYERS: LayerNode[] = [];
const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";
const INSPECTOR_TABS = [
  { id: "inspect" as const, testID: "inspector-tab-inspect", a11y: "Inspect", label: "Properties" },
  { id: "theme" as const, testID: "inspector-tab-theme", a11y: "Theme", label: "Theme" },
] as const;
const LAYER_ICONS: Record<LayerKind, IconName> = {
  image: "Image", text: "Type", heading: "Type", svg: "Sparkles", button: "Square", input: "Square", container: "Layers",
};
function isLayerKind(kind: string): kind is LayerKind {
  return Object.hasOwn(LAYER_ICONS, kind);
}
function layerIconName(kind: string | undefined): IconName {
  return kind && isLayerKind(kind) ? LAYER_ICONS[kind] : "Layers";
}

export type WorkspaceCommentFilter = "all" | "open" | "resolved";

export interface WorkspaceInspectorPaneProps {
  slug: string; visible: boolean; agentWorking: boolean;
  resize: { active: boolean; onStart: (x: number) => void; onMove: (e: { pagePosition: { x: number; y?: number }; pressedButton?: string | null }) => void; onEnd: () => void };
  canvas: {
    allPageFrames: () => DesignFrame[]; allPageReferences: () => CanvasReference[];
    selectedFrame: () => DesignFrame | null; selectedRefId: () => string | null;
    webViewRefs: Readonly<Record<string, WebViewRef | undefined>>; mirrorFrameJs?: (frameId: string, script: string) => void;
  };
  comments: { pinnedWithNumber: () => { comment: DesignComment; number: number }[]; draft: Signal<string>; filter: Signal<WorkspaceCommentFilter>; onSubmit: () => void };
  popovers: { openTreeMenuId: () => string | null; setTreeMenuId: (id: string | null) => void; presetOpen: () => boolean; setPresetOpen: (open: boolean) => void };
  actions: CanvasActionHost & {
    selectLayer: (frameId: string, selector: string, additive?: boolean) => void;
    clearPickedElement: () => void; copySelectedElement: () => void; deleteSelectedElement: (selector: string) => void;
    frameContextMenu: (frame: DesignFrame, pos: Point) => void; referenceContextMenu: (ref: CanvasReference, pos: Point) => void;
    addPresetFrame: (spec: DevicePresetSpec) => void;
  };
}

function computeVisibleLayers(slug: string, fid: string, all: LayerNode[]): LayerNode[] {
  if (all.length === 0) return EMPTY_LAYERS;
  const expanded = expandedLayersForFrame(slug, fid);
  const bySel = new Map(all.map((n) => [n.selector, n]));
  const memo = new Map<string, boolean>();
  const isOpen = (sel: string | null | undefined): boolean => {
    let cur = sel ?? null, ok = true;
    const chain: string[] = [];
    for (let i = 0; cur && i < 64; i++) {
      const c = memo.get(cur);
      if (c !== undefined) { ok = c; break; }
      if (expanded?.[cur] !== true) { ok = false; memo.set(cur, false); break; }
      chain.push(cur); cur = bySel.get(cur)?.parentSelector ?? null;
    }
    for (const s of chain) memo.set(s, ok);
    return ok;
  };
  return all.filter((n) => !n.parentSelector || isOpen(n.parentSelector));
}

function findLayerOrAncestor(layers: LayerNode[], selector: string) {
  const bySel = new Map(layers.map((n) => [n.selector, n]));
  let layer = bySel.get(selector);
  if (!layer && layers.length > 0) {
    const parts = selector.split(/\s*>\s*/);
    while (parts.length > 1 && !layer) { parts.pop(); layer = bySel.get(parts.join(" > ")); }
  }
  return { layer, bySel };
}

export function estimateLayerRowOffsetY(
  slug: string,
  frames: readonly DesignFrame[],
  targetFrameId: string,
  targetSelector: string | null,
  defaultCollapsed: boolean,
  limits: Readonly<Record<string, number>>,
): number | null {
  let y = TREE_HEADER_OFFSET;
  for (const frame of frames) {
    if (frame.id === targetFrameId) {
      if (!targetSelector) return y;
      const vis = computeVisibleLayers(slug, frame.id, layersForFrame(slug, frame.id));
      const idx = vis.findIndex((n) => n.selector === targetSelector);
      return idx >= 0 ? y + LAYER_ROW_STEP + idx * LAYER_ROW_STEP : y;
    }
    y += LAYER_ROW_STEP;
    if (!isFrameTreeExpanded(slug, frame.id, defaultCollapsed)) continue;
    const total = computeVisibleLayers(slug, frame.id, layersForFrame(slug, frame.id)).length;
    const shown = Math.min(total, limits[frame.id] ?? LAYER_PAGE_SIZE);
    if (shown > 0) y += shown * LAYER_ROW_STEP + (total > shown ? LAYER_MORE_STEP : 0);
  }
  return null;
}

function scrollTargetForRow(rowTop: number, rowH: number, vpH: number, contentH?: number): number {
  const ideal = Math.round(rowTop - Math.max(0, Math.round((vpH - rowH) * 0.35)));
  const maxY = contentH !== undefined && contentH >= rowH ? Math.max(0, contentH - vpH) : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(maxY, ideal));
}

function useLayerAutoScroll(deps: {
  slug: () => string; visible: () => boolean; selectedFrame: () => DesignFrame | null;
  selectedLayerSelector: () => string | null; allPageFrames: () => DesignFrame[];
  defaultCollapsedFrames: () => boolean; framesSectionCollapsed: Signal<boolean>; frameLayerLimits: Signal<Record<string, number>>;
}) {
  const rows = new Map<string, ViewRef>();
  let frameList: ListRef | undefined, treeScroll: ScrollRef | undefined, treeContent: ViewRef | undefined;
  let scrollY = 0, pendingReveal: { key: string; reveal: (animated: boolean) => void } | undefined;

  effect(() => {
    if (!deps.visible()) return;
    canvasSelectionRevision();
    const fid = deps.selectedFrame()?.id;
    if (activeInspectorTab() !== "inspect" || !fid || isResolvingLayerSelection()) return;
    const slug = deps.slug(), selector = deps.selectedLayerSelector();
    const layers = selector ? layersForFrame(slug, fid) : [];
    const { layer, bySel } = selector ? findLayerOrAncestor(layers, selector) : { layer: undefined, bySel: new Map<string, LayerNode>() };
    if (selector && !layer) return;

    const rowKey = layer ? `${fid}:${layer.selector}` : fid;
    untracked(() => batch(() => {
      deps.framesSectionCollapsed.set(false);
      if (!layer) return;
      const defCol = deps.defaultCollapsedFrames();
      if (!isFrameTreeExpanded(slug, fid, defCol)) toggleFrameTreeExpanded(slug, fid, defCol);
      let p = layer.parentSelector;
      for (let d = layer.depth; p && d > 0; d--) {
        if (!isLayerExpanded(slug, fid, p)) toggleLayerExpanded(slug, fid, p);
        p = bySel.get(p)?.parentSelector;
      }
      const idx = computeVisibleLayers(slug, fid, layers).findIndex((n) => n.selector === layer.selector);
      if (idx >= (deps.frameLayerLimits()[fid] ?? LAYER_PAGE_SIZE)) {
        deps.frameLayerLimits.update((m) => ({ ...m, [fid]: Math.ceil((idx + 1) / LAYER_PAGE_SIZE) * LAYER_PAGE_SIZE }));
      }
    }));

    let cancelled = false, jumpedByEstimate = false, raf1 = 0, raf2 = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined, verifyTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      cancelAnimationFrame(raf1); cancelAnimationFrame(raf2);
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
      if (verifyTimer !== undefined) { clearTimeout(verifyTimer); verifyTimer = undefined; }
    };
    const scrollUnrealizedRow = (scroll: ScrollRef, attempt: number) => {
      const frames = untracked(deps.allPageFrames), idx = frames.findIndex((f) => f.id === fid);
      if (idx >= 0 && frames.length > EAGER_FRAME_ROW_LIMIT) frameList?.scrollToIndex({ index: idx, animated: false });
      const estY = untracked(() => estimateLayerRowOffsetY(
        slug, frames, fid, layer?.selector ?? null, deps.defaultCollapsedFrames(), deps.frameLayerLimits(),
      ));
      if (estY === null) return;
      void scroll.measure().then((vp) => {
        if (cancelled || !vp) return;
        const vpH = vp.bounds.size.height;
        if (vpH < 1) { if (attempt < 5) retryTimer = setTimeout(() => scrollIntoView(attempt + 1, false), 50); return; }
        const targetY = scrollTargetForRow(estY, LAYER_ROW_HEIGHT, vpH);
        scrollY = targetY; jumpedByEstimate = true;
        scroll.scrollTo({ y: targetY, animated: false });
        if (attempt < 5) retryTimer = setTimeout(() => scrollIntoView(attempt + 1, false), 65);
      }).catch(() => {});
    };
    const scrollIntoView = (attempt: number, animated: boolean) => {
      if (cancelled || !treeScroll) return;
      const scroll = treeScroll, row = rows.get(rowKey);
      if (!row) { scrollUnrealizedRow(scroll, attempt); return; }
      void Promise.all([scroll.measure(), row.measure(), treeContent ? treeContent.measure() : Promise.resolve(null)]).then(([vp, item, inner]) => {
        if (cancelled || !vp || !item) return;
        const vpH = vp.bounds.size.height, rowH = item.bounds.size.height;
        if (rowH < 1 && attempt >= 1) { scrollUnrealizedRow(scroll, attempt); return; }
        if (rowH < 1 || vpH < 1) { if (attempt < 4) retryTimer = setTimeout(() => scrollIntoView(attempt + 1, animated), 45); return; }
        pendingReveal = undefined;
        const topInVp = item.pagePosition.y - vp.pagePosition.y;
        if (topInVp >= 8 && topInVp + rowH <= vpH - 8) return;
        const targetY = inner && inner.bounds.size.height >= rowH
          ? scrollTargetForRow(item.pagePosition.y - inner.pagePosition.y, rowH, vpH, inner.bounds.size.height)
          : Math.max(0, Math.round(scrollY + (topInVp < 0 ? topInVp : Math.max(0, topInVp + rowH - vpH))));
        scrollY = targetY;
        scroll.scrollTo({ y: targetY, animated: animated && !jumpedByEstimate && !reduceMotion() });
        if (attempt === 0) verifyTimer = setTimeout(() => scrollIntoView(1, false), 110);
      }).catch(() => {});
    };
    const reveal = (animated: boolean) => { clearTimers(); raf1 = requestAnimationFrame(() => { if (!cancelled) raf2 = requestAnimationFrame(() => scrollIntoView(0, animated)); }); };
    pendingReveal = { key: rowKey, reveal }; reveal(true);
    return () => { pendingReveal = undefined; cancelled = true; clearTimers(); };
  });

  return {
    registerRow: (key: string, ref: ViewRef) => { rows.set(key, ref); if (pendingReveal?.key === key) pendingReveal.reveal(false); },
    unregisterRow: (key: string) => { rows.delete(key); },
    setFrameList: (ref: ListRef) => { frameList = ref; },
    setTreeScroll: (ref: ScrollRef) => { if (treeScroll !== ref) { treeScroll = ref; scrollY = 0; } },
    setTreeContent: (ref: ViewRef) => { treeContent = ref; },
    onScroll: (y: number) => { scrollY = y; },
  };
}

function TreeActionPopover(props: {
  open: boolean; onOpenChange: (open: boolean) => void; testID: string; accessibilityLabel: string;
  popupClass?: string; actions: () => CanvasActionEntry[]; onClose: () => void;
}) {
  return (
    <UiPopover
      open={props.open} onOpenChange={(e) => props.onOpenChange(e.open)}
      placement="bottom" align="end" offset={4} closeOnEscape closeOnPressOutside
      popupClass={props.popupClass ?? `w-44 gap-0.5 border p-1 shadow-md rounded-lg ${SQUIRCLE}`}
      trigger={
        <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel} class="size-5 items-center justify-center rounded bg-transparent">
          <View class="flex-row items-center gap-0.5">
            <View class="size-[2.5px] rounded-full bg-muted-foreground" />
            <View class="size-[2.5px] rounded-full bg-muted-foreground" />
            <View class="size-[2.5px] rounded-full bg-muted-foreground" />
          </View>
        </Button>
      }
    >
      <If when={props.open}>
        <Each of={filterActionsForSurface(props.actions(), "popover")} key={(e, i) => (e.kind === "separator" ? `sep-${i}` : e.id)}>
          {(entry) => {
            const actionItem = () => {
              const current = entry();
              return current.kind === "item" ? current : null;
            };
            return (
              <If when={actionItem()} else={<UiDivider />}>
                {(item) => (
                  <Button
                    testID={item().testID} disabled={item().disabled}
                    onPress={() => { props.onClose(); item().run(); }}
                    class={`h-7 flex-row items-center gap-2 rounded px-2 ${item().destructive ? "hover:bg-destructive/10" : "hover:bg-field"}`}
                  >
                    <UiIcon name={item().icon} size={12} tone={item().destructive ? "destructive" : "icon"} />
                    <Text class={`${item().destructive ? "text-destructive" : "text-foreground"} ${CTRL}`}>{item().label}</Text>
                  </Button>
                )}
              </If>
            );
          }}
        </Each>
      </If>
    </UiPopover>
  );
}

function ScrubNumberRow(props: { label: string; accessibilityLabel: string; value: number; min: number; max: number; disabled: boolean; onChange: (n: number) => void }) {
  return (
    <UiPropRow label={props.label} scrub={{ value: props.value, min: props.min, max: props.max, disabled: props.disabled, onChange: props.onChange }}>
      <UiPillField
        value={String(props.value)} unit="px" disabled={props.disabled} accessibilityLabel={props.accessibilityLabel}
        onChange={(v) => { const n = Number.parseInt(v, 10); if (!Number.isNaN(n)) props.onChange(Math.max(props.min, Math.min(props.max, n))); }}
      />
    </UiPropRow>
  );
}

function InspectorFrameRows(props: { frames: DesignFrame[]; onList: (ref: ListRef) => void; children: (f: () => DesignFrame) => JSX.Element }) {
  return (
    <If when={props.frames.length > EAGER_FRAME_ROW_LIMIT} else={<Each of={props.frames} key={(f) => f.id}>{(f) => props.children(f)}</Each>}>
      <List viewport="parent" ref={props.onList} each={props.frames} keyExtractor={(f) => f.id} estimatedItemSize={30} contentClass="gap-0.5">
        {(item) => <Each of={[item()]} key={(f) => f.id}>{(f) => props.children(f)}</Each>}
      </List>
    </If>
  );
}

function InspectorCommentsTab(props: { slug: string; agentWorking: boolean; comments: WorkspaceInspectorPaneProps["comments"]; onFocusFrame: (f: DesignFrame) => void }) {
  const editing = signal<{ id: string; draft: string } | null>(null);
  const replyDrafts = signal<Record<string, string>>({});
  const all = computed(() => commentsForProject(props.slug));
  const counts = computed(() => { const l = all(), res = l.filter((c) => c.resolved).length; return { open: l.length - res, resolved: res, all: l.length }; });
  const visible = computed(() => {
    const mode = props.comments.filter();
    if (mode === "open") return all().filter((c) => !c.resolved);
    return mode === "resolved" ? all().filter((c) => c.resolved) : all();
  });
  const pinMap = computed(() => new Map(props.comments.pinnedWithNumber().map((i) => [i.comment.id, i.number])));
  const titleMap = computed(() => new Map((projectBySlug(props.slug)?.project.frames ?? []).map((f) => [f.id, f.title])));
  const frameTitle = (fid: string) => (fid.startsWith("page:") || fid === "__canvas__" ? "Canvas" : (titleMap().get(fid) ?? fid));

  return (
    <View class="flex-1 min-h-0 p-3 gap-2.5">
      <View class="flex-row items-center gap-1.5">
        <UiSegmented<WorkspaceCommentFilter>
          class="flex-1 min-w-0"
          options={[{ id: "open", label: `Open (${counts().open})` }, { id: "resolved", label: `Resolved (${counts().resolved})` }, { id: "all", label: `All (${counts().all})` }]}
          value={props.comments.filter()} onChange={(v) => props.comments.filter.set(v)}
        />
        <If when={counts().open > 0}>
          <UiButton testID="fix-all-comments-btn" label="Fix all" icon="Sparkles" size="sm" variant="secondary" disabled={props.agentWorking} onPress={() => fixCommentsWithAgent(props.slug, all().filter((c) => !c.resolved))} />
        </If>
      </View>

      <If
        when={visible().length > 0}
        else={
          <View class="flex-1 items-center justify-center px-4">
            <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>No comments</Text>
            <Text class={`text-muted-foreground text-center pt-1 ${CAP}`}>Press C and click a frame or the canvas to add a comment.</Text>
          </View>
        }
      >
        <List each={visible()} keyExtractor={(c) => c.id} estimatedItemSize={76} class="flex-1 min-h-0">
          {(comment) => {
            const isSel = () => activeCommentId() === comment().id;
            const pinNum = () => pinMap().get(comment().id) ?? null;
            const isEditing = () => editing()?.id === comment().id;
            return (
              <View class={`mb-2 border p-2.5 gap-1.5 rounded-lg ${SQUIRCLE}`} style={{ ...glassStyle(), ...(isSel() ? { borderColor: token("accent") } : {}) }} classList={{ "opacity-60": comment().resolved }}>
                <View class="flex-row items-center justify-between gap-2">
                  <Button
                    testID={`comment-select-${comment().id}`}
                    onPress={() => {
                      setActiveCommentId(comment().id);
                      const target = (projectBySlug(props.slug)?.project.frames ?? []).find((f) => f.id === comment().frameId);
                      if (target) { setActivePageId(target.page); setActiveFrameId(target.id); props.onFocusFrame(target); }
                    }}
                    class="flex-1 min-w-0 flex-row items-center gap-1.5"
                  >
                    <If when={pinNum() !== null}>
                      <View class="px-1.5 py-0.5 bg-field border border-hairline rounded-full">
                        <Text class={`text-foreground ${CAP} tabular-nums font-[${token("weight-emphasis")}]`}>{`#${pinNum()}`}</Text>
                      </View>
                    </If>
                    <Text class={`text-foreground ${CTRL} line-clamp-1 font-[${token("weight-emphasis")}]`}>{comment().author}</Text>
                    <Text class={`flex-1 text-left text-muted-foreground ${CAP} line-clamp-1`}>{frameTitle(comment().frameId)}</Text>
                  </Button>
                  <If when={!isEditing()}>
                    <View class="flex-row items-center gap-0.5 shrink-0">
                      <UiIconButton icon="Pencil" size={11.5} accessibilityLabel="Edit comment" tooltip="Edit comment" class="size-6" onPress={() => { editing.set({ id: comment().id, draft: comment().body }); setUiInputFocused(true); }} />
                      <UiIconButton icon={comment().resolved ? "Undo2" : "Check"} size={11.5} accessibilityLabel={comment().resolved ? "Reopen" : "Resolve"} tooltip={comment().resolved ? "Reopen" : "Resolve"} class="size-6" onPress={() => toggleCommentResolved(props.slug, comment().id)} />
                      <If when={!comment().resolved}>
                        <UiIconButton icon="Sparkles" size={11.5} accessibilityLabel="Fix comment with agent" tooltip={isCommentBeingFixed(props.slug, comment().id) ? "Fixing…" : "Fix with agent"} disabled={props.agentWorking || isCommentBeingFixed(props.slug, comment().id)} onPress={() => fixCommentsWithAgent(props.slug, [comment()])} class="size-6" />
                      </If>
                      <If when={typeof comment().x === "number" && typeof comment().y === "number"}>
                        <UiIconButton icon="MessageSquare" size={11.5} accessibilityLabel="Send comment to chat" tooltip="Send to chat" onPress={() => askAgentAboutComment(props.slug, comment())} class="size-6" />
                      </If>
                      <UiIconButton icon="Trash2" size={11.5} accessibilityLabel="Delete comment" tooltip="Delete comment" onPress={() => deleteComment(props.slug, comment().id)} class="size-6" />
                    </View>
                  </If>
                </View>

                <If when={isEditing()} else={<Text class={`text-foreground ${CTRL}`}>{comment().body}</Text>}>
                  <View class="gap-1.5">
                    <UiInput value={editing()?.draft ?? ""} onChange={(draft) => editing.set({ id: comment().id, draft })} accessibilityLabel="Edit sidebar comment" />
                    <View class="flex-row items-center justify-end gap-1.5">
                      <UiButton label="Cancel" size="sm" variant="ghost" onPress={() => { editing.set(null); setUiInputFocused(false); }} />
                      <UiButton label="Save" size="sm" variant="primary" onPress={() => { editComment(props.slug, comment().id, editing()?.draft ?? ""); editing.set(null); setUiInputFocused(false); }} />
                    </View>
                  </View>
                </If>

                <If when={(comment().replies ?? []).length > 0}>
                  <View class="gap-1 border-t border-hairline pt-1.5">
                    <Each of={comment().replies ?? []} key={(r) => r.id}>
                      {(rep) => (
                        <View class="rounded bg-field px-2 py-1 gap-0.5">
                          <View class="flex-row items-center justify-between gap-1">
                            <Text class={`text-foreground ${CAP} font-[${token("weight-emphasis")}]`}>{rep().author}</Text>
                            <UiIconButton icon="Trash2" size={10} accessibilityLabel="Delete reply" onPress={() => deleteCommentReply(props.slug, comment().id, rep().id)} class="size-4" />
                          </View>
                          <Text class={`text-foreground ${CTRL}`}>{rep().body}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>

                <If when={!isEditing()}>
                  <View class="flex-row items-center gap-1 pt-1">
                    <View class="flex-1 min-w-0">
                      <UiInput value={replyDrafts()[comment().id] ?? ""} onChange={(v) => replyDrafts.update((m) => ({ ...m, [comment().id]: v }))} placeholder="Reply…" accessibilityLabel="Reply in sidebar" />
                    </View>
                    <UiButton
                      label="Reply" size="sm" variant="secondary" disabled={!(replyDrafts()[comment().id] ?? "").trim()}
                      onPress={() => {
                        const body = (replyDrafts()[comment().id] ?? "").trim();
                        if (!body) return;
                        addCommentReply(props.slug, comment().id, body);
                        replyDrafts.update((m) => ({ ...m, [comment().id]: "" }));
                      }}
                    />
                  </View>
                </If>
              </View>
            );
          }}
        </List>
      </If>

      <View class="gap-1.5 border-t border-hairline pt-2">
        <UiInput value={props.comments.draft()} onChange={(v) => props.comments.draft.set(v)} onSubmit={props.comments.onSubmit} placeholder={pendingCommentPin() ? "Add pinned comment…" : "Add a comment…"} />
        <UiButton label="Post comment" size="sm" variant="primary" disabled={!props.comments.draft().trim()} onPress={props.comments.onSubmit} />
      </View>
    </View>
  );
}

export function WorkspaceInspectorPane(props: WorkspaceInspectorPaneProps) {
  const framesCollapsed = signal(false);
  const refsCollapsed = signal(false);
  const bgTokensOpen = signal(false);
  const frameFonts = signal<Record<string, string>>({});
  const layerLimits = signal<Record<string, number>>({});
  const defaultCollapsed = computed(() => props.canvas.allPageFrames().length > EAGER_FRAME_ROW_LIMIT);
  let frameRowAdditive: boolean | null = null;
  let layerRowAdditive: boolean | null = null;
  const isAdditivePress = (mods?: ModifierFlagsLike): boolean =>
    mods !== undefined
      ? Boolean(mods.shift || isPrimaryModifier(mods))
      : Boolean(nativeShiftKeyHeld() || nativeCommandKeyHeld());

  const selectedFrameIdSet = computed<ReadonlySet<string>>(() => new Set(selectedFrameIds()));
  const pickedSet = computed<ReadonlySet<string>>(() => new Set(pickedElements().map((i) => i.selector)));
  const selectedLayerSel = computed(() => pickedElements().at(-1)?.selector ?? null);
  const inspectedEl = computed<ReturnType<typeof currentPickedElement>>((prev) => (isResolvingLayerSelection() ? (prev ?? null) : currentPickedElement()));

  const autoScroll = useLayerAutoScroll({
    slug: () => props.slug, visible: () => props.visible, selectedFrame: () => props.canvas.selectedFrame(),
    selectedLayerSelector: selectedLayerSel, allPageFrames: () => props.canvas.allPageFrames(),
    defaultCollapsedFrames: defaultCollapsed, framesSectionCollapsed: framesCollapsed, frameLayerLimits: layerLimits,
  });

  const patchElementStyles = (selector: string, styles: Record<string, string>, opts?: { commit?: boolean }) => {
    const fid = activeFrameId();
    if (props.agentWorking || !fid || Object.keys(styles).length === 0) return;
    const picked = pickedElements(), hasSel = picked.some((p) => p.selector === selector);
    const targets = picked.length > 1 && hasSel ? picked.map((p) => p.selector) : [selector];
    if (hasSel) updatePickedElementStyles(styles);
    const wv = props.canvas.webViewRefs[fid];
    if (!wv) return;
    const js = `window.__lanePatchStyles?.(${JSON.stringify(targets.length > 1 ? targets : (targets[0] ?? selector))}, ${JSON.stringify(styles)}, ${opts?.commit !== false});`;
    wv.injectJavaScript(js);
    props.canvas.mirrorFrameJs?.(fid, js);
  };
  const quickAdd = (selector: string, kind: "text" | "button" | "card" | "image") => {
    const fid = activeFrameId();
    if (!props.agentWorking && fid && currentPickedElement()?.selector === selector) {
      props.canvas.webViewRefs[fid]?.injectJavaScript(`window.__laneQuickAdd?.(${JSON.stringify(selector)}, ${JSON.stringify(kind)});`);
    }
  };
  const livePatchTokenVar = (cssVar: string, hex: string) => {
    const js = `window.__lanePatchTokenVar ? window.__lanePatchTokenVar(${JSON.stringify(cssVar)}, ${JSON.stringify(hex)}) : (document.documentElement.style.setProperty(${JSON.stringify(cssVar)}, ${JSON.stringify(hex)}), window.__laneRefreshPicked?.());`;
    for (const ref of Object.values(props.canvas.webViewRefs)) ref?.injectJavaScript(js);
    props.canvas.mirrorFrameJs?.("", js);
  };
  const applyFrameBg = (frameId: string, raw: string) => {
    const val = raw.trim();
    if (updateFrame(props.slug, frameId, { background: val || undefined }) && val) {
      props.canvas.webViewRefs[frameId]?.injectJavaScript(`document.body && (document.body.style.backgroundColor = ${JSON.stringify(val)});`);
    }
  };
  const defaultFont = FONT_FAMILY_PRESETS[0]?.value ?? "";

  return (
    <If when={props.visible}>
      <SidebarResizeHandle side="right" offset={rightInspectorWidth()} resizing={props.resize.active} onStart={props.resize.onStart} onMove={props.resize.onMove} onEnd={props.resize.onEnd} />
      <View testID="right-inspector" class="shrink-0 min-h-0 border-l border-hairline bg-sidebar p-0 gap-0" style={{ width: rightInspectorWidth() }}>
        <View class="h-9 shrink-0 flex-row items-center justify-between border-b border-hairline px-3">
          <View class="flex-row items-center gap-4">
            {INSPECTOR_TABS.map((tab) => (
              <Button testID={tab.testID} accessibilityLabel={tab.a11y} onPress={() => setInspectorTab(tab.id)} class="py-1">
                <Text
                  class={`${CTRL} line-clamp-1 font-[${token(activeInspectorTab() === tab.id ? "weight-emphasis" : "weight-regular")}]`}
                  classList={{ "text-foreground": activeInspectorTab() === tab.id, "text-muted-foreground hover:text-foreground": activeInspectorTab() !== tab.id }}
                >
                  {tab.label}
                </Text>
              </Button>
            ))}
          </View>
          <View class="flex-row items-center gap-1">
            <UiIconButton icon="MessageSquare" size={13} accessibilityLabel="Comments" tooltip="Comments" active={activeInspectorTab() === "comments"} onPress={() => setInspectorTab("comments")} class="size-6" />
            <UiIconButton icon="X" size={13} accessibilityLabel="Close inspector" tooltip={`Close inspector (${formatShortcut("mod+shift+i")})`} onPress={toggleRightInspector} class="size-6" />
          </View>
        </View>

        <If when={activeInspectorTab() === "inspect"}>
          <View class="flex-1 min-h-0">
            <Scroll testID="inspector-layer-tree" ref={autoScroll.setTreeScroll} onScroll={({ offset }) => autoScroll.onScroll(offset.y)} class="shrink-0 border-b border-hairline max-h-60">
              <View ref={autoScroll.setTreeContent} class="px-2 py-2 gap-0.5">
                <View class="h-6 flex-row items-center justify-between px-1.5">
                  <Text class={`text-muted-foreground ${CAP}`}>{`${props.canvas.allPageFrames().length} ${props.canvas.allPageFrames().length === 1 ? "frame" : "frames"}`}</Text>
                  <View class="flex-row items-center gap-0.5">
                    <UiPopover
                      open={props.popovers.presetOpen()} onOpenChange={(e) => props.popovers.setPresetOpen(e.open)}
                      placement="left" align="start" offset={6} closeOnEscape closeOnPressOutside popupClass={`border p-0 shadow-md rounded-xl ${SQUIRCLE}`}
                      trigger={<Button accessibilityLabel="Add frame" disabled={props.agentWorking} tooltip="Add frame" class="size-5 items-center justify-center rounded hover:bg-field"><UiIcon name="Plus" size={12} tone="icon-muted" /></Button>}
                    >
                      <If when={props.popovers.presetOpen()}><FramePresetMenu onSelectPreset={props.actions.addPresetFrame} /></If>
                    </UiPopover>
                    <UiIconButton
                      icon={framesCollapsed() ? "ChevronRight" : "ChevronDown"} size={11}
                      accessibilityLabel={framesCollapsed() ? "Expand frames list" : "Collapse frames list"}
                      tooltip={framesCollapsed() ? "Expand frames" : "Collapse frames"}
                      onPress={() => framesCollapsed.update((v) => !v)} class="size-5"
                    />
                  </View>
                </View>

                <If when={!framesCollapsed()}>
                  <InspectorFrameRows frames={props.canvas.allPageFrames()} onList={autoScroll.setFrameList}>
                    {(frame) => {
                      const fid = frame().id;
                      cleanup(() => autoScroll.unregisterRow(fid));
                      const isSel = () => selectedFrameIdSet().has(fid) && !hasSelectedLayer(fid);
                      const allLayers = computed(() => layersForFrame(props.slug, fid));
                      const expanded = computed(() => isFrameTreeExpanded(props.slug, fid, defaultCollapsed()));
                      const visLayers = computed(() => (expanded() ? computeVisibleLayers(props.slug, fid, allLayers()) : EMPTY_LAYERS));
                      const shown = computed(() => { const l = visLayers(), cap = layerLimits()[fid] ?? LAYER_PAGE_SIZE; return l.length > cap ? l.slice(0, cap) : l; });
                      const hiddenMore = computed(() => Math.max(0, visLayers().length - shown().length));
                      const menuKey = `frame:${fid}`;
                      return (
                        <View class="gap-0.5">
                          <View
                            testID={`layer-tree-frame-${fid}`} ref={(r) => autoScroll.registerRow(fid, r)}
                            onPressDown={(e) => { frameRowAdditive = isAdditivePress(e.modifiers); }}
                            onContextMenu={(e) => props.actions.frameContextMenu(frame(), e.pagePosition)}
                            class="group h-7 flex-row items-center gap-1 px-1.5 rounded-md"
                            classList={{ "bg-selection-row": isSel(), "hover:bg-field": !isSel(), "opacity-50": Boolean(frame().hidden) }}
                          >
                            <Button accessibilityLabel={expanded() ? `Collapse ${frame().title}` : `Expand ${frame().title}`} onPress={() => { frameRowAdditive = null; toggleFrameTreeExpanded(props.slug, fid, defaultCollapsed()); }} class="size-4 shrink-0 items-center justify-center rounded">
                              <If when={allLayers().length > 0}><UiIcon name={expanded() ? "ChevronDown" : "ChevronRight"} size={10} tone="icon-muted" /></If>
                            </Button>
                            <Button
                              onPress={() => {
                                const add = frameRowAdditive !== null ? frameRowAdditive : Boolean(nativeShiftKeyHeld() || nativeCommandKeyHeld());
                                frameRowAdditive = null;
                                if (add) toggleFrameInSelection(fid);
                                else setActiveFrameId(fid);
                              }}
                              class="flex-1 min-w-0 flex-row items-center gap-1.5"
                            >
                              <UiIcon name="Frame" size={12} tone={isSel() ? "foreground" : "icon-muted"} />
                              <Text class={`flex-1 text-foreground ${CAP} line-clamp-1`}>{frame().title}</Text>
                            </Button>
                            <If when={Boolean(frame().hidden)}><UiIcon name="EyeOff" size={11} tone="icon-muted" /></If>
                            <If when={Boolean(frame().locked)}><UiIcon name="Lock" size={11} tone="icon-muted" /></If>
                            <TreeActionPopover
                              open={props.popovers.openTreeMenuId() === menuKey}
                              onOpenChange={(open) => props.popovers.setTreeMenuId(open ? menuKey : null)}
                              testID={`frame-more-${fid}`} accessibilityLabel={`Frame actions for ${frame().title}`}
                              actions={() => buildFrameActions(frame(), props.actions)} onClose={() => props.popovers.setTreeMenuId(null)}
                            />
                          </View>

                          <If when={expanded() && shown().length > 0}>
                            <Each of={shown()} key={(n) => `${fid}:${n.selector}`}>
                              {(layer) => {
                                const key = `${fid}:${layer().selector}`;
                                cleanup(() => autoScroll.unregisterRow(key));
                                const picked = () => activeFrameId() === fid && pickedSet().has(layer().selector);
                                const open = () => isLayerExpanded(props.slug, fid, layer().selector);
                                return (
                                  <View
                                    testID={`layer-tree-row-${fid}-${layer().selector}`} ref={(r) => autoScroll.registerRow(key, r)}
                                    onPressDown={(e) => { layerRowAdditive = isAdditivePress(e.modifiers); }}
                                    class="h-7 flex-row items-center gap-1 pr-1.5 rounded-md"
                                    classList={{ "bg-selection-row": picked(), "hover:bg-field": !picked() }}
                                    style={{ paddingLeft: 12 + Math.min(layer().depth, 8) * 10 }}
                                  >
                                    <If when={layer().childCount > 0} else={<View class="size-3.5 shrink-0" />}>
                                      <Button accessibilityLabel={open() ? "Collapse layer" : "Expand layer"} onPress={() => { layerRowAdditive = null; toggleLayerExpanded(props.slug, fid, layer().selector); }} class="size-3.5 items-center justify-center rounded hover:bg-card">
                                        <UiIcon name={open() ? "ChevronDown" : "ChevronRight"} size={11} tone="icon-muted" />
                                      </Button>
                                    </If>
                                    <Button
                                      onPress={() => {
                                        const add = layerRowAdditive !== null ? layerRowAdditive : Boolean(nativeShiftKeyHeld() || nativeCommandKeyHeld());
                                        layerRowAdditive = null;
                                        props.actions.selectLayer(fid, layer().selector, add);
                                      }}
                                      class="flex-1 min-w-0 flex-row items-center gap-1.5"
                                    >
                                      <UiIcon name={layerIconName(layer().kind)} size={12.5} tone={picked() ? "foreground" : "icon-muted"} />
                                      <Text class={`flex-1 text-foreground ${CAP} line-clamp-1`}>{layer().label}</Text>
                                    </Button>
                                  </View>
                                );
                              }}
                            </Each>
                            <If when={hiddenMore() > 0}>
                              <Button testID={`layer-tree-more-${fid}`} accessibilityLabel={`Show ${hiddenMore()} more layers`} onPress={() => layerLimits.update((m) => ({ ...m, [fid]: (m[fid] ?? LAYER_PAGE_SIZE) + LAYER_PAGE_SIZE }))} class="h-6 flex-row items-center justify-center rounded-md px-2 hover:bg-field">
                                <Text class={`text-muted-foreground ${CAP} tabular-nums`}>{`Show ${hiddenMore()} more layers`}</Text>
                              </Button>
                            </If>
                          </If>
                        </View>
                      );
                    }}
                  </InspectorFrameRows>
                </If>

                <View class="mt-1 h-6 flex-row items-center justify-between px-1.5">
                  <Button
                    accessibilityLabel={refsCollapsed() ? "Expand references" : "Collapse references"}
                    onPress={() => refsCollapsed.update((v) => !v)}
                    class="flex-1 min-w-0 flex-row items-center gap-1.5"
                  >
                    <Text class={`text-muted-foreground ${CAP}`}>References</Text>
                    <If when={props.canvas.allPageReferences().length > 0}>
                      <Text class="rounded bg-field px-1.5 text-muted-foreground text-[11px]/[14px] line-clamp-1 tabular-nums">{String(props.canvas.allPageReferences().length)}</Text>
                    </If>
                  </Button>
                  <View class="flex-row items-center gap-0.5">
                    <UiIconButton
                      icon="Plus" size={12} accessibilityLabel="+ Add reference" disabled={props.agentWorking} tooltip="Add reference"
                      onPress={() => {
                        refsCollapsed.set(false);
                        addCanvasReference(props.slug, activePageId());
                      }}
                      class="size-5"
                    />
                    <UiIconButton
                      testID="inspector-refs-toggle"
                      icon={refsCollapsed() ? "ChevronRight" : "ChevronDown"} size={11}
                      accessibilityLabel={refsCollapsed() ? "Expand references list" : "Collapse references list"}
                      tooltip={refsCollapsed() ? "Expand references" : "Collapse references"}
                      onPress={() => refsCollapsed.update((v) => !v)} class="size-5"
                    />
                  </View>
                </View>

                <If when={!refsCollapsed()}>
                  <Each of={props.canvas.allPageReferences()} key={(r) => r.id}>
                    {(r) => {
                      const menuKey = `ref:${r().id}`, sel = () => props.canvas.selectedRefId() === r().id;
                      return (
                        <View onContextMenu={(e) => props.actions.referenceContextMenu(r(), e.pagePosition)} class={`h-6 flex-row items-center gap-1.5 px-1.5 rounded-[5px] ${SQUIRCLE}`} classList={{ "bg-selection-row": sel(), "hover:bg-field": !sel(), "opacity-50": Boolean(r().hidden) }}>
                          <UiIcon name="Image" size={11} tone={sel() ? "accent" : "icon-muted"} />
                          <Button testID={`inspector-ref-row-${r().id}`} accessibilityLabel={`Focus reference ${r().title}`} onPress={() => props.actions.focusReference(r())} class="flex-1 min-w-0 flex-row items-center">
                            <Text class={`flex-1 ${CAP} line-clamp-1`} classList={{ "text-accent": sel(), "text-foreground": !sel() }}>{r().title}</Text>
                          </Button>
                          <If when={Boolean(r().locked)}><UiIcon name="Lock" size={10} tone="icon-muted" /></If>
                          <TreeActionPopover
                            open={props.popovers.openTreeMenuId() === menuKey}
                            onOpenChange={(open) => props.popovers.setTreeMenuId(open ? menuKey : null)}
                            testID={`ref-more-${r().id}`} accessibilityLabel={`Reference actions for ${r().title}`}
                            popupClass="w-44 gap-0.5 border p-1"
                            actions={() => buildReferenceActions(r(), props.actions)} onClose={() => props.popovers.setTreeMenuId(null)}
                          />
                        </View>
                      );
                    }}
                  </Each>
                </If>

                <ComponentLibrarySection
                  slug={props.slug}
                  activeFrameFile={props.canvas.selectedFrame()?.file ?? null}
                  disabled={props.agentWorking || Boolean(props.canvas.selectedFrame()?.locked)}
                />
              </View>
            </Scroll>

            <If
              when={props.canvas.selectedFrame()}
              else={
                <View class="gap-1.5 px-3 py-3">
                  <Text class={`text-foreground ${CAP} font-[${token("weight-emphasis")}]`}>No selection</Text>
                  <Text class={`text-muted-foreground ${CAP}`}>Select a frame or element to inspect.</Text>
                </View>
              }
            >
              {(frame) => (
                <Scroll class="flex-1 min-h-0" classList={{ "pointer-events-none": isResolvingLayerSelection() }} accessibilityState={{ busy: isResolvingLayerSelection() }}>
                  <If
                    when={inspectedEl()}
                    else={
                      <View class="pb-4">
                        <View class="border-b border-hairline px-3 py-3 gap-2">
                          <Text class={`text-foreground pb-0.5 ${CAP} font-[${token("weight-emphasis")}]`}>Frame</Text>
                          <UiPropRow label="Name">
                            <UiPillField value={frame().title} disabled={props.agentWorking} onChange={(title) => updateFrame(props.slug, frame().id, { title })} placeholder="Frame title" accessibilityLabel="Frame title" />
                          </UiPropRow>
                          <ScrubNumberRow label="Width" accessibilityLabel="Frame width" value={frame().width} min={32} max={2560} disabled={props.agentWorking || Boolean(frame().locked)} onChange={(width) => updateFrame(props.slug, frame().id, { width })} />
                          <ScrubNumberRow label="Height" accessibilityLabel="Frame height" value={frame().height} min={32} max={2560} disabled={props.agentWorking || Boolean(frame().locked)} onChange={(height) => updateFrame(props.slug, frame().id, { height })} />
                          <UiPropRow label="Status">
                            <UiSegmented<FrameStatus>
                              dense
                              class="flex-1"
                              options={frame().status === "rejected" ? [{ id: "draft", label: "Draft" }, { id: "approved", label: "Approved" }, { id: "rejected", label: "Rejected" }] : [{ id: "draft", label: "Draft" }, { id: "approved", label: "Approved" }]}
                              value={frame().status} disabled={props.agentWorking} onChange={(status) => setFrameStatus(props.slug, frame().id, status)}
                            />
                          </UiPropRow>
                        </View>

                        <View class="px-3 py-3 gap-2">
                          <Text class={`text-foreground pb-0.5 ${CAP} font-[${token("weight-emphasis")}]`}>Appearance</Text>
                          <UiPropRow label="Background">
                            <ColorTokenPopover
                              slug={props.slug} open={bgTokensOpen()} onOpenChange={(o) => bgTokensOpen.set(o)} preferHex
                              value={frame().background ?? rgbToHex(token("card")).toUpperCase()}
                              displayValue={rgbToHex(frame().background ?? token("card")).toUpperCase()}
                              triggerLabel="Frame background" swatchToggleLabel="Frame background swatch"
                              disabled={props.agentWorking || Boolean(frame().locked)}
                              onTextChange={(val) => applyFrameBg(frame().id, val)}
                              onPick={(hex) => applyFrameBg(frame().id, hex)}
                            />
                          </UiPropRow>
                          <ScrubNumberRow label="Radius" accessibilityLabel="Frame radius" value={frame().borderRadius ?? 0} min={0} max={128} disabled={props.agentWorking || Boolean(frame().locked)} onChange={(borderRadius) => updateFrame(props.slug, frame().id, { borderRadius })} />
                          <UiPropRow label="Font">
                            <UiSelect
                              items={FONT_FAMILY_PRESETS.map((p) => ({ value: p.value, title: p.label }))}
                              value={frameFonts()[frame().id] ?? defaultFont} accessibilityLabel="Frame font family"
                              disabled={props.agentWorking || Boolean(frame().locked)}
                              onChange={(ev) => {
                                const val = ev.value;
                                if (!val) return;
                                frameFonts.update((prev) => ({ ...prev, [frame().id]: val }));
                                props.canvas.webViewRefs[frame().id]?.injectJavaScript(`window.__lanePatchStyle?.("body", "fontFamily", ${JSON.stringify(val)});`);
                              }}
                              popupClass="w-52 gap-0.5 border p-1 shadow-md"
                              itemClass="rounded-md px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
                              trigger={
                                <Button disabled={props.agentWorking || Boolean(frame().locked)} class={`h-7 flex-1 flex-row items-center justify-between gap-1.5 rounded-lg ${SQUIRCLE} bg-field px-2 border border-hairline hover:bg-muted focus-visible:border-ring`}>
                                  <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                                    <UiIcon name="Type" size={11.5} tone="icon-muted" />
                                    <Text class={`flex-1 text-left text-foreground ${CAP} line-clamp-1`}>{primaryFontLabel(frameFonts()[frame().id])}</Text>
                                  </View>
                                  <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
                                </Button>
                              }
                            />
                          </UiPropRow>
                        </View>
                      </View>
                    }
                  >
                    {(el) => (
                      <ElementInspector
                        slug={props.slug} frameFile={frame().file} element={el()} selectedCount={pickedElements().length}
                        disabled={props.agentWorking || Boolean(frame().locked)} agentWorking={props.agentWorking}
                        onClear={props.actions.clearPickedElement} onDelete={props.actions.deleteSelectedElement}
                        onCopy={props.actions.copySelectedElement}
                        onPatchStyle={(sel, prop, val) => patchElementStyles(sel, { [prop]: val }, { commit: true })}
                        onPatchStyles={patchElementStyles} onQuickAdd={quickAdd}
                      />
                    )}
                  </If>
                </Scroll>
              )}
            </If>
          </View>
        </If>

        <If when={activeInspectorTab() === "theme"}><ThemePanel slug={props.slug} onTokenApplied={livePatchTokenVar} /></If>
        <If when={activeInspectorTab() === "comments"}>
          <InspectorCommentsTab slug={props.slug} agentWorking={props.agentWorking} comments={props.comments} onFocusFrame={props.actions.focusFrame} />
        </If>
      </View>
    </If>
  );
}
