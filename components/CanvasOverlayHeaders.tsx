import {
  cleanup as onCleanup, colorScheme, computed, effect, signal, Text, token, untracked, View,
  type AnimatedNode, type JSX, type MouseEvent, type Point,
} from "nsh";
import { Button, Input } from "nsh/base";
import {
  archiveRaceForProject, customHarnessBadge, exportRaceCardForProject, harnessIconId, hasSelectedLayer, isDeviceChromeEnabled,
  modelsForHarness, openCompareModal, queueComposerInsert, removeCanvasReference, setActiveCommentId, setActiveFrameId,
  setCanvasTool, setRaceBlindModeForProject, setUiInputFocused, squadPlayerForFrame,
} from "../store";
import type { CanvasReference, DesignFrame } from "../types";
import { HarnessBadgeIcon, UiIcon, UiIconButton, SQUIRCLE } from "../ui";
import { chromeOffsets } from "../ui/device-catalog";
import { FRAME_HEADER_HEIGHT } from "./canvas-frame-index";
import { REFERENCE_CORNERS, type CanvasPointerController, type RectBox } from "./canvas-pointer";
import { RACE_CANDIDATE_GAP, type CanvasRaceLayout } from "./canvas-vector-stage";
import { FrameWorkingBeam, FrameWorkingIndicator } from "./FrameWorkingIndicator";
import { formatCandidateAudit, formatCandidateDisplay, formatElapsedMs, isRaceBlinded, shortRacePrompt } from "./race-format";
import { RaceCandidateActions } from "./RaceCandidateActions";
import type { FrameMeasureGuide, WorkspaceCamera } from "./workspace-camera";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";
const LEADING_GPU_BOX_W = 640;

interface CanvasTooltipState {
  label: string;
  keycap: string | null;
  left: number;
  top: number;
}

function parseTooltipParts(raw: string): { label: string; keycap: string | null } {
  const trimmed = raw.trim();
  const match = /^(.*?)\s*\(([^)]{1,18})\)$/.exec(trimmed);
  if (match && trimmed.length <= 56) {
    return { label: match[1], keycap: match[2] };
  }
  return { label: trimmed, keycap: null };
}

function createCanvasTooltipController(camera: WorkspaceCamera) {
  const active = signal<CanvasTooltipState | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };
  const hide = () => {
    clearTimer();
    if (untracked(active) !== null) active.set(null);
  };
  onCleanup(clearTimer);
  effect(() => {
    if (camera.isGestureActive() || camera.isDragging()) hide();
  });
  const show = (text: string, e: MouseEvent, buttonSize = 20) => {
    clearTimer();
    if (camera.isGestureActive() || camera.isDragging()) return;
    const vp = camera.viewportPoint(e.pagePosition);
    const btnCenterX = vp.x - e.position.x + buttonSize * 0.5;
    const btnTopY = vp.y - e.position.y;
    const btnBottomY = btnTopY + buttonSize;
    const parts = parseTooltipParts(text);
    const vpSize = untracked(camera.viewportSize);
    const estW = Math.min(260, Math.max(64, (parts.label.length + (parts.keycap ? parts.keycap.length + 3 : 0)) * 6.8 + 20));
    const maxLeft = Math.max(8, vpSize.width - estW - 8);
    const left = Math.round(Math.max(8, Math.min(maxLeft, btnCenterX - estW * 0.5)));
    const top = Math.round(btnTopY >= 38 ? btnTopY - 30 : btnBottomY + 6);
    timer = setTimeout(() => {
      timer = null;
      if (!camera.isGestureActive() && !camera.isDragging()) {
        active.set({ label: parts.label, keycap: parts.keycap, left, top });
      }
    }, 280);
  };
  return { active, show, hide };
}

function CanvasHeaderTooltipView(props: { state: () => CanvasTooltipState | null }) {
  return (
    <If when={props.state()}>
      {(tip) => (
        <View
          testID="canvas-header-tooltip"
          class={`absolute max-w-[260px] flex-row items-center gap-2 border border-border bg-tooltip px-2.5 py-1.5 rounded-lg ${SQUIRCLE} shadow-[0_4px_14px_rgba(0,0,0,0.22)] pointer-events-none`}
          style={{ left: tip().left, top: tip().top, zIndex: 60 }}
        >
          <Text class="min-w-0 shrink text-(--type-caption-size)/(--type-caption-leading) text-tooltip-foreground line-clamp-1">
            {tip().label}
          </Text>
          <If when={Boolean(tip().keycap)}>
            <Text class="shrink-0 text-(--type-caption-size)/(--type-caption-leading) text-tooltip-muted line-clamp-1">
              {tip().keycap ?? ""}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

export function clampLeadingMaxWidth(visualW: number, vpW: number, trailingReserve: number, boxCap: number): number {
  const maxFit = Math.max(0, Math.min(boxCap, Math.floor(vpW), Math.floor(visualW)));
  const raw = Math.max(0, maxFit - trailingReserve);
  if (raw < 24) return raw;
  return Math.min(raw, Math.max(24, Math.floor(raw / 8) * 8));
}

function makeZoomOpacity(zoomAnim: AnimatedNode, docW: number, fadeStart: number, fadeSpan: number): AnimatedNode {
  const safeW = Math.max(1, docW);
  const z0 = Math.max(0.0001, fadeStart / safeW);
  const z1 = Math.max(z0 + 0.0001, (fadeStart + Math.max(1, fadeSpan)) / safeW);
  return zoomAnim.interpolate({ inputRange: [z0, z1], outputRange: [0, 1], extrapolate: "clamp" });
}

function ScreenTrackedBeam(props: {
  camera: WorkspaceCamera; docX: number; docY: number; width: number; height: number;
  radius: number; active: boolean; nativeMetal?: boolean; color?: string; testID?: string;
}) {
  const g = computed(() => {
    const o = props.camera.worldOrigin();
    const wx = props.docX - o.x, wy = props.docY - o.y;
    return {
      boxX: wx === 0 ? props.camera.panXAnim : props.camera.zoomAnim.mul(wx).add(props.camera.panXAnim),
      boxY: wy === 0 ? props.camera.panYAnim : props.camera.zoomAnim.mul(wy).add(props.camera.panYAnim),
      boxW: props.camera.zoomAnim.mul(props.width),
      boxH: props.camera.zoomAnim.mul(props.height),
      radius: props.camera.zoomAnim.mul(props.radius),
    };
  });
  return <FrameWorkingBeam active={props.active} nativeMetal={props.nativeMetal} boxX={g().boxX} boxY={g().boxY} boxW={g().boxW} boxH={g().boxH} radius={g().radius} color={props.color} testID={props.testID} />;
}

/**
 * Zero-flash 120Hz canvas overlay header.
 *
 * The outer GPU-transformed Views keep constant fixed Yoga bounds (`width`, `height`,
 * `left`, `top`, `pointerEvents: "box-none"`) so zoom settles NEVER re-run their `style`
 * effect or invoke AppKit `setFrame:` on a layer-transformed NSView. Optional trailing
 * actions ride an independent right-edge GPU sibling anchored at `docX + docW`.
 */
function ScreenTrackedHeader(props: {
  camera: WorkspaceCamera; docX: number; docY: number; docW: number; yOffset: number; height: number;
  fadeStart: number; fadeSpan: number; forceOpaque?: boolean; interactiveMinW?: number;
  drag?: { dx: AnimatedNode; dy: AnimatedNode }; cursor?: "default" | "grab" | "grabbing";
  testID?: string; wrapTestId?: boolean; accessibilityLabel?: string; class: string;
  rebaseOnSettle?: boolean;
  renderTrailing?: () => JSX.Element; trailingFadeStart?: number; trailingReserve?: number; trailingSlotW?: number;
  leadingBoxW?: number; zIndex?: number;
  onPressDown?: (e: { pagePosition: Point; modifiers?: { platform?: boolean; shift?: boolean } }) => void;
  onPress?: () => void; onContextMenu?: (e: { pagePosition: Point }) => void;
  children: (leadingMaxW: () => number, settledW: () => number) => JSX.Element;
}) {
  const boxW = props.leadingBoxW ?? LEADING_GPU_BOX_W;
  const trailingSlotW = props.trailingSlotW ?? (props.trailingReserve ?? 96);
  const hasTrailing = Boolean(props.renderTrailing);

  const anchor = computed<{ wx: number; wy: number; ready: boolean; left: number; anchorY: number }>((prev) => {
    const ready = props.camera.initialCameraReady();
    const o = props.camera.worldOrigin();
    const wx = props.docX - o.x, wy = props.docY - o.y;
    const cam = props.rebaseOnSettle ? props.camera.viewportCamera() : untracked(() => props.camera.viewportCamera());
    const nextLeft = Math.round(cam.panX + wx * cam.zoom);
    const nextAnchorY = Math.round(cam.panY + wy * cam.zoom);
    const moved = !prev || prev.ready !== ready || prev.wx !== wx || prev.wy !== wy;
    const left = moved || props.rebaseOnSettle ? nextLeft : prev.left;
    const anchorY = moved || props.rebaseOnSettle ? nextAnchorY : prev.anchorY;
    if (prev && prev.ready === ready && prev.wx === wx && prev.wy === wy && prev.left === left && prev.anchorY === anchorY) return prev;
    return { wx, wy, ready, left, anchorY };
  });
  const transform = computed(() => {
    const p = anchor();
    const tx = props.camera.screenOffsetX(p.wx, p.left);
    const ty = props.camera.screenOffsetY(p.wy, p.anchorY);
    return props.drag
      ? [{ translateX: tx.add(props.drag.dx) }, { translateY: ty.add(props.drag.dy) }]
      : [{ translateX: tx }, { translateY: ty }];
  });
  const opacity = computed<number | AnimatedNode>(() =>
    props.forceOpaque ? 1 : makeZoomOpacity(props.camera.zoomAnim, props.docW, props.fadeStart, props.fadeSpan),
  );

  // Trailing actions are visible DOM views: keep rightAnchor purely GPU-transformed (never rebase on settle)
  // so AppKit never calls `setFrame:` on a visible layer-transformed trailing toolbar.
  const rightAnchor = computed<{ wx: number; wy: number; ready: boolean; left: number; anchorY: number }>((prev) => {
    const ready = props.camera.initialCameraReady();
    const o = props.camera.worldOrigin();
    const wx = props.docX + props.docW - o.x, wy = props.docY - o.y;
    const cam = untracked(() => props.camera.viewportCamera());
    const nextLeft = Math.round(cam.panX + wx * cam.zoom);
    const nextAnchorY = Math.round(cam.panY + wy * cam.zoom);
    const moved = !prev || prev.ready !== ready || prev.wx !== wx || prev.wy !== wy;
    const left = moved ? nextLeft : prev.left;
    const anchorY = moved ? nextAnchorY : prev.anchorY;
    if (prev && prev.ready === ready && prev.wx === wx && prev.wy === wy && prev.left === left && prev.anchorY === anchorY) return prev;
    return { wx, wy, ready, left, anchorY };
  });
  const rightTransform = computed(() => {
    const p = rightAnchor();
    const tx = props.camera.screenOffsetX(p.wx, p.left);
    const ty = props.camera.screenOffsetY(p.wy, p.anchorY);
    return props.drag
      ? [{ translateX: tx.add(props.drag.dx) }, { translateY: ty.add(props.drag.dy) }]
      : [{ translateX: tx }, { translateY: ty }];
  });

  const settledW = computed(() => props.docW * props.camera.viewportCamera().zoom);
  const trailingMinW = props.trailingFadeStart ?? 120;
  const trailingVisible = computed(() => hasTrailing && (props.forceOpaque || settledW() >= trailingMinW));
  const leadingMaxW = computed(() => {
    const reserve = trailingVisible() ? (props.trailingReserve ?? 72) : 4;
    return clampLeadingMaxWidth(settledW(), props.camera.viewportSize().width, reserve, boxW);
  });
  const trailingOpacity = computed<number | AnimatedNode>(() =>
    makeZoomOpacity(props.camera.zoomAnim, props.docW, trailingMinW, 28),
  );
  const pointerEvents = () => {
    if (props.interactiveMinW === undefined) return "auto";
    return props.forceOpaque || settledW() >= props.interactiveMinW ? "auto" : "none";
  };

  const leadingLayer = (
    <View
      class="absolute"
      style={{
        left: anchor().left,
        top: anchor().anchorY - props.yOffset,
        width: boxW,
        height: props.height,
        zIndex: props.zIndex,
        opacity: opacity(),
        pointerEvents: "box-none",
        transform: transform(),
      }}
    >
      <View
        testID={props.wrapTestId ? undefined : props.testID}
        accessibilityLabel={props.accessibilityLabel}
        onContextMenu={props.onContextMenu}
        onPressDown={props.onPressDown}
        onPress={props.onPress}
        class={`h-full self-start flex-row items-center overflow-hidden ${props.class}`}
        style={{
          maxWidth: leadingMaxW(),
          pointerEvents: pointerEvents(),
          cursor: props.cursor,
        }}
      >
        {props.children(leadingMaxW, settledW)}
      </View>
    </View>
  );

  if (!hasTrailing) return leadingLayer;

  const trailingLayer = (
    <View
      class="absolute"
      style={{
        left: rightAnchor().left - trailingSlotW,
        top: rightAnchor().anchorY - props.yOffset,
        width: trailingSlotW,
        height: props.height,
        zIndex: props.zIndex,
        opacity: trailingOpacity(),
        pointerEvents: "box-none",
        transform: rightTransform(),
      }}
    >
      <View
        class="w-full h-full flex-row items-center justify-end"
        style={{
          pointerEvents: trailingVisible() ? "box-none" : "none",
          cursor: "default",
        }}
      >
        {props.renderTrailing?.()}
      </View>
    </View>
  );

  if (props.wrapTestId) {
    return (
      <View testID={props.testID} class="absolute inset-0" style={{ pointerEvents: "box-none" }}>
        {leadingLayer}
        {trailingLayer}
      </View>
    );
  }

  return (
    <>
      {leadingLayer}
      {trailingLayer}
    </>
  );
}

export function FrameMeasureGuideLayer(props: { guides: () => FrameMeasureGuide[]; camera: WorkspaceCamera }) {
  return (
    <Each of={props.guides()} key={(g) => g.id}>
      {(g) => {
        const gx = () => props.camera.docToWorldX(g().x1), gy = () => props.camera.docToWorldY(g().y1);
        const color = () => (g().kind === "align" ? token("accent") : token("measure"));
        return (
          <View class="pointer-events-none">
            <View
              class="absolute origin-top-left"
              style={{
                left: gx(), top: gy(), width: g().axis === "x" ? g().length : 1, height: g().axis === "y" ? g().length : 1,
                backgroundColor: color(), transform: g().axis === "x" ? [{ scaleY: props.camera.invZoomAnim }] : [{ scaleX: props.camera.invZoomAnim }],
              }}
            />
            <If when={Boolean(g().dots?.length)}>
              <Each of={g().dots ?? []} key={(d) => `${d.x}:${d.y}`}>
                {(dot) => (
                  <View
                    class="absolute size-[5px] rounded-full origin-center"
                    style={{ left: props.camera.docToWorldX(dot().x) - 2.5, top: props.camera.docToWorldY(dot().y) - 2.5, backgroundColor: color(), transform: [{ scale: props.camera.invZoomAnim }] }}
                  />
                )}
              </Each>
            </If>
            <If when={g().kind === "distance" && Boolean(g().label)}>
              <View
                testID={`frame-measure-badge-${g().id}`}
                class={`bg-measure px-1.5 py-0.5 absolute rounded-sm ${SQUIRCLE} origin-center`}
                style={{ left: gx() + (g().axis === "x" ? g().length / 2 : 0), top: gy() + (g().axis === "y" ? g().length / 2 : 0), transform: [{ translateX: -14 }, { translateY: -9 }, { scale: props.camera.invZoomAnim }] }}
              >
                <Text class={`text-measure-foreground ${CAP} line-clamp-1 tabular-nums`}>{g().label ?? ""}</Text>
              </View>
            </If>
          </View>
        );
      }}
    </Each>
  );
}

export function CanvasOverlayHeaders(props: {
  slug: string; camera: WorkspaceCamera; pointer: CanvasPointerController;
  isTurnBusy: () => boolean; isRustReady: () => boolean; nativeFrameTitles?: () => boolean;
  nativeMetalBeam?: () => boolean;
  currentTool: () => string;
  isSpaceHeld: () => boolean; activeAgentLabel: () => string;
  visibleHeaderFrames: () => DesignFrame[]; visibleHeaderReferences: () => CanvasReference[];
  visibleCanvasRaceLayouts: () => CanvasRaceLayout[]; totalRaceCount: () => number;
  selectedFrameIdSet: () => ReadonlySet<string>; workingFrameIdSet: () => ReadonlySet<string>;
  selectedRefIds: () => string[]; selectedRefIdSet: () => ReadonlySet<string>;
  visibleRefById: () => Map<string, CanvasReference>; referenceBounds: (ref: CanvasReference) => RectBox;
  renamingFrameId: () => string | null; renameFrameDraft: () => string;
  onRenameDraftChange: (v: string) => void; onCommitFrameRename: (frameId: string) => void;
  showGhostBuildingFrame: () => boolean; ghostWidth: number; ghostHeight: number;
  onFrameContextMenu: (frame: DesignFrame, pos: Point) => void;
  onPreviewReference: (ref: CanvasReference) => void; onClearPickedElement: () => void;
}) {
  const dragAnim = { dx: props.pointer.dragScreenDx, dy: props.pointer.dragScreenDy };
  const tooltip = createCanvasTooltipController(props.camera);
  const isRefDragged = (r: CanvasReference) => {
    const v = props.pointer.visual();
    return v.kind === "ref-drag" && (v.refId === r.id || (!r.locked && props.selectedRefIds().length > 1 && props.selectedRefIdSet().has(r.id)));
  };
  const resizableRef = () => {
    if (props.isTurnBusy() || props.currentTool() !== "select" || props.isSpaceHeld()) return null;
    const id = props.selectedRefIds()[0];
    const ref = id ? props.visibleRefById().get(id) : undefined;
    return ref && !ref.locked ? ref : null;
  };
  const refCursor = (r: CanvasReference): "default" | "grab" | "grabbing" => {
    if (props.isTurnBusy() || r.locked) return "default";
    return isRefDragged(r) ? "grabbing" : "grab";
  };

  const suppressOverlayPointer = () => props.camera.isDragging() || props.pointer.visual().kind === "marquee";

  return (
    <View class="absolute inset-0" style={{ pointerEvents: suppressOverlayPointer() ? "none" : "box-none", opacity: props.isRustReady() ? 1 : 0 }}>
      <If when={props.pointer.marqueeRect()}>
        {(rect) => (
          <View
            testID="canvas-marquee-box"
            class="border border-accent bg-accent/12 absolute rounded-xs pointer-events-none"
            style={{
              left: props.camera.worldToScreenX(props.camera.docToWorldX(rect().x)),
              top: props.camera.worldToScreenY(props.camera.docToWorldY(rect().y)),
              width: Math.max(1, rect().width * props.camera.zoom),
              height: Math.max(1, rect().height * props.camera.zoom),
              zIndex: 25,
            }}
          />
        )}
      </If>

      <Each of={props.visibleHeaderReferences()} key={(r) => r.id}>
        {(r) => {
          const b = () => props.referenceBounds(r());
          const nativeRefTitle = () => Boolean(props.nativeFrameTitles?.()) && !isRefDragged(r());
          return (
            <ScreenTrackedHeader
              camera={props.camera} docX={b().x} docY={b().y} docW={b().width}
              yOffset={24} height={24} zIndex={10} fadeStart={28} fadeSpan={24} forceOpaque={isRefDragged(r())} interactiveMinW={34}
              rebaseOnSettle={nativeRefTitle()}
              drag={isRefDragged(r()) ? dragAnim : undefined} cursor={refCursor(r())}
              testID={`canvas-ref-header-${r().id}`}
              class=""
              trailingFadeStart={108}
              trailingReserve={92}
              trailingSlotW={96}
              renderTrailing={() => (
                <View class="flex-row items-center gap-0.5 shrink-0">
                  <UiIconButton icon="Eye" size={11} accessibilityLabel={`Preview ${r().title}`} onMouseEnter={(e) => tooltip.show("Preview full size", e, 20)} onMouseLeave={tooltip.hide} onPress={() => { tooltip.hide(); props.onPreviewReference(r()); }} class="size-5" />
                  <UiIconButton icon="SplitView" size={11} accessibilityLabel={`Compare ${r().title}`} onMouseEnter={(e) => tooltip.show("Compare", e, 20)} onMouseLeave={tooltip.hide} onPress={() => { tooltip.hide(); openCompareModal(r().id); }} class="size-5" />
                  <UiIconButton icon="Paperclip" size={11} accessibilityLabel={`Attach ${r().title} to chat`} onMouseEnter={(e) => tooltip.show("Attach to chat", e, 20)} onMouseLeave={tooltip.hide} onPress={() => { tooltip.hide(); queueComposerInsert(`@ref:${r().id} (${r().title}) `); }} class="size-5" />
                  <UiIconButton icon="Trash2" size={11} accessibilityLabel={`Remove ${r().title}`} onMouseEnter={(e) => tooltip.show("Remove reference", e, 20)} onMouseLeave={tooltip.hide} disabled={props.isTurnBusy()} onPress={() => { tooltip.hide(); removeCanvasReference(props.slug, r().id); }} class="size-5" />
                </View>
              )}
              onPressDown={(e) => props.pointer.startRefPressDown(r(), e.pagePosition, e.modifiers)}
            >
              {(leadingW) => (
                <Text
                  class={`min-w-0 shrink overflow-hidden text-muted-foreground ${CTRL} line-clamp-1`}
                  style={{ maxWidth: leadingW(), opacity: nativeRefTitle() ? 0.001 : 1 }}
                >
                  {r().title}
                </Text>
              )}
            </ScreenTrackedHeader>
          );
        }}
      </Each>

      <If when={resizableRef()}>
        {(ref) => (
          <Each of={REFERENCE_CORNERS} key={(c) => c}>
            {(corner) => {
              const fromL = corner().endsWith("w"), fromT = corner().startsWith("n");
              const pos = computed(() => {
                void props.camera.initialCameraReady();
                const o = props.camera.worldOrigin(), b = props.referenceBounds(ref());
                const cam = untracked(() => props.camera.viewportCamera());
                const wx = b.x + (fromL ? 0 : b.width) - o.x, wy = b.y + (fromT ? 0 : b.height) - o.y;
                return { wx, wy, x: Math.round(cam.panX + wx * cam.zoom), y: Math.round(cam.panY + wy * cam.zoom) };
              });
              const tf = computed(() => {
                const p = pos(), tx = props.camera.screenOffsetX(p.wx, p.x), ty = props.camera.screenOffsetY(p.wy, p.y);
                const v = props.pointer.visual();
                return v.kind === "ref-drag" && v.refId === ref().id
                  ? [{ translateX: tx.add(dragAnim.dx) }, { translateY: ty.add(dragAnim.dy) }]
                  : [{ translateX: tx }, { translateY: ty }];
              });
              return (
                <View
                  testID={`ref-resize-${corner()}-${ref().id}`} accessibilityLabel={`Resize ${ref().title}`}
                  onPressDown={(e) => props.pointer.startRefResizePressDown(ref(), corner(), e.pagePosition)}
                  class="absolute z-20 size-6 items-center justify-center"
                  classList={{ "cursor-nwse-resize": fromL === fromT, "cursor-nesw-resize": fromL !== fromT }}
                  style={{ left: pos().x - 12, top: pos().y - 12, transform: tf() }}
                >
                  <View class="size-2 rounded-xs border-[1.5px] border-accent bg-card pointer-events-none" />
                </View>
              );
            }}
          </Each>
        )}
      </If>

      <Each of={props.visibleHeaderFrames().filter((f) => props.workingFrameIdSet().has(f.id))} key={(f) => `beam:${f.id}`}>
        {(f) => {
          const off = () => chromeOffsets(f(), isDeviceChromeEnabled());
          return (
            <ScreenTrackedBeam
              camera={props.camera} active nativeMetal={props.nativeMetalBeam?.()} docX={f().x} docY={f().y}
              width={f().width + off().padLeft + off().padRight} height={f().height + off().padTop + off().padBottom}
              radius={isDeviceChromeEnabled() ? off().outerRadius : (f().borderRadius ?? 2)}
              color={squadPlayerForFrame(props.slug, f().id)?.color}
            />
          );
        }}
      </Each>

      <Each of={props.visibleHeaderFrames()} key={(f) => f.id}>
        {(f) => {
          const sel = () => props.selectedFrameIdSet().has(f().id);
          const work = () => props.workingFrameIdSet().has(f().id);
          const drag = () => props.pointer.draggedFrameIdSet().has(f().id);
          const ren = () => props.renamingFrameId() === f().id;
          const nativeTitle = () => Boolean(props.nativeFrameTitles?.()) && !ren() && !drag();
          const off = () => chromeOffsets(f(), isDeviceChromeEnabled());
          return (
            <ScreenTrackedHeader
              camera={props.camera} docX={f().x} docY={f().y} docW={f().width + off().padLeft + off().padRight}
              yOffset={FRAME_HEADER_HEIGHT} height={FRAME_HEADER_HEIGHT} fadeStart={20} fadeSpan={20} forceOpaque={ren()} interactiveMinW={28}
              rebaseOnSettle={nativeTitle()}
              drag={drag() ? dragAnim : undefined} cursor={drag() ? "grabbing" : "default"}
              testID={`frame-header-${f().id}`} accessibilityLabel={`Frame ${f().title}`}
              class="px-0.5"
              trailingFadeStart={96}
              trailingReserve={26}
              trailingSlotW={28}
              renderTrailing={() => (
                <If when={!ren() && props.currentTool() !== "play"}>
                  <UiIconButton
                    testID={`frame-preview-${f().id}`}
                    icon="Play"
                    size={11}
                    variant="ghost"
                    accessibilityLabel={`Play preview for ${f().title}`}
                    onMouseEnter={(e) => tooltip.show("Preview (P)", e, 20)}
                    onMouseLeave={tooltip.hide}
                    onPress={() => {
                      tooltip.hide();
                      props.onClearPickedElement();
                      setActiveFrameId(f().id);
                      setActiveCommentId(null);
                      setCanvasTool("play");
                    }}
                    class="size-5 rounded hover:bg-field"
                  />
                </If>
              )}
              onContextMenu={(e) => props.onFrameContextMenu(f(), e.pagePosition)}
              onPressDown={(e) => props.pointer.startFrameHeaderPressDown(f(), e.pagePosition, e.modifiers)}
              onPress={() => {
                if (props.pointer.wasRecentDrag(100) || props.pointer.wasRecentAdditivePress(240)) return;
                props.onClearPickedElement(); setActiveFrameId(f().id); setActiveCommentId(null);
              }}
            >
              {(leadingW) => (
                <If
                  when={ren()}
                  else={
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <If when={props.isTurnBusy()}>
                        <View testID={`frame-agent-lock-${f().id}`} accessibilityLabel="Editing locked while agent works" class="shrink-0">
                          <UiIcon name="Lock" size={11} tone="icon-muted" />
                        </View>
                      </If>
                      <Text
                        testID={`frame-title-${f().id}`}
                        style={{
                          maxWidth: Math.max(24, leadingW() - (props.isTurnBusy() ? 18 : 4)),
                          opacity: nativeTitle() ? 0.001 : 1,
                        }}
                        class={`min-w-0 shrink overflow-hidden ${CTRL} line-clamp-1`}
                        classList={{ "text-accent": work() || (sel() && !hasSelectedLayer(f().id)), "text-muted-foreground": !work() && (!sel() || hasSelectedLayer(f().id)) }}
                      >
                        {f().title}
                      </Text>
                    </View>
                  }
                >
                  <Input
                    testID={`frame-rename-input-${f().id}`} accessibilityLabel="Rename frame"
                    value={props.renameFrameDraft()} onFocus={() => setUiInputFocused(true)}
                    onBlur={() => props.onCommitFrameRename(f().id)}
                    onChange={({ value }) => props.onRenameDraftChange(value)}
                    onSubmit={() => props.onCommitFrameRename(f().id)}
                    class={`h-5 rounded border border-ring bg-field px-1 text-foreground ${CTRL} min-w-24`}
                  />
                </If>
              )}
            </ScreenTrackedHeader>
          );
        }}
      </Each>

      <If when={props.showGhostBuildingFrame()}>
        <ScreenTrackedBeam camera={props.camera} active docX={0} docY={0} width={props.ghostWidth} height={props.ghostHeight} radius={24} testID="ghost-frame-working-beam" />
        <ScreenTrackedHeader
          camera={props.camera} docX={0} docY={0} docW={props.ghostWidth} yOffset={FRAME_HEADER_HEIGHT} height={FRAME_HEADER_HEIGHT}
          fadeStart={20} fadeSpan={20} testID="ghost-frame-header"
          class="px-0.5 pointer-events-none"
        >
          {() => <Text class={`min-w-0 shrink text-accent ${CTRL} line-clamp-1`}>{`Building with ${props.activeAgentLabel()}…`}</Text>}
        </ScreenTrackedHeader>
      </If>

      <Each of={props.visibleCanvasRaceLayouts()} key={(row) => row.race.raceId}>
        {(rl) => {
          const race = () => rl().race;
          const dragged = () => { const v = props.pointer.visual(); return v.kind === "race-drag" && v.raceId === race().raceId; };
          const prompt = () => shortRacePrompt(race().prompt);
          const blinded = () => isRaceBlinded(race());
          const doneCount = () => race().candidates.filter((c) => c.status === "completed" || c.status === "promoted").length;
          const totalCount = () => race().candidates.length;
          const anyRunning = () => race().status === "running" || race().candidates.some((c) => c.status === "running");
          const nativeRaceTitle = () => Boolean(props.nativeFrameTitles?.()) && !dragged();

          return (
            <>
              <ScreenTrackedHeader
                camera={props.camera} docX={rl().sectionX} docY={rl().sectionY} docW={rl().sectionW}
                yOffset={30} height={24} fadeStart={36} fadeSpan={32} interactiveMinW={48}
                rebaseOnSettle={nativeRaceTitle()}
                drag={dragged() ? dragAnim : undefined} cursor={dragged() ? "grabbing" : "grab"}
                testID={`canvas-race-row-${race().raceId}`} wrapTestId
                class=""
                trailingFadeStart={150}
                trailingReserve={116}
                trailingSlotW={124}
                renderTrailing={() => (
                  <View class="h-6 flex-row items-center gap-0.5 rounded-md border border-hairline bg-card/85 px-0.5">
                    <If
                      when={blinded()}
                      else={
                        <UiIconButton
                          testID={`canvas-race-blind-${race().raceId}`}
                          icon="EyeOff"
                          size={11}
                          variant="ghost"
                          accessibilityLabel={`Enable blind mode for Race ${rl().roundNumber}`}
                          onMouseEnter={(e) => tooltip.show("Hide model names (Blind arena)", e, 20)}
                          onMouseLeave={tooltip.hide}
                          onPress={() => { tooltip.hide(); setRaceBlindModeForProject(props.slug, race().raceId, true, false); }}
                          class="size-5 rounded hover:bg-field"
                        />
                      }
                    >
                      <Button
                        testID={`canvas-race-reveal-${race().raceId}`}
                        accessibilityLabel={`Reveal models for Race ${rl().roundNumber}`}
                        onPress={() => { tooltip.hide(); setRaceBlindModeForProject(props.slug, race().raceId, true, true); }}
                        class="h-5 flex-row items-center gap-1 rounded px-1.5 hover:bg-selection-row active:scale-[0.97]"
                      >
                        <UiIcon name="Eye" size={11} tone="icon" />
                        <Text class={`text-foreground ${CAP} font-[${token("weight-emphasis")}]`}>Reveal</Text>
                      </Button>
                    </If>
                    <If when={!anyRunning()}>
                      <UiIconButton
                        testID={`canvas-race-export-${race().raceId}`}
                        icon="Download"
                        size={11}
                        variant="ghost"
                        accessibilityLabel={`Export Race ${rl().roundNumber} card`}
                        onMouseEnter={(e) => tooltip.show("Export shareable Race Card PNG", e, 20)}
                        onMouseLeave={tooltip.hide}
                        onPress={() => { tooltip.hide(); void exportRaceCardForProject(props.slug, race().raceId, colorScheme()); }}
                        class="size-5 rounded hover:bg-field"
                      />
                    </If>
                    <UiIconButton
                      icon="Archive"
                      size={11}
                      variant="ghost"
                      accessibilityLabel={`Hide Race ${rl().roundNumber} from canvas`}
                      onMouseEnter={(e) => tooltip.show("Hide from canvas (Archive)", e, 20)}
                      onMouseLeave={tooltip.hide}
                      onPress={() => { tooltip.hide(); archiveRaceForProject(props.slug, race().raceId); }}
                      class="size-5 rounded hover:bg-field"
                    />
                  </View>
                )}
                onPressDown={(e) => props.pointer.startRacePressDown(race().raceId, e.pagePosition, rl().sectionX, rl().sectionY)}
              >
                {(leadingW) => {
                  const compactTag = () => {
                    const n = rl().roundNumber;
                    if (anyRunning()) return leadingW() >= 112 ? `Race ${n} · ${doneCount()}/${totalCount()}` : `Race ${n}`;
                    if (rl().rowIndex === 0 && props.totalRaceCount() > 1 && leadingW() >= 120) return `Race ${n} · Latest`;
                    return `Race ${n}`;
                  };
                  const showBlindBadge = () => blinded() && leadingW() >= 112;
                  const tagEstW = () => Math.min(leadingW(), Math.ceil(compactTag().length * 7.4 + 22));
                  const blindEstW = () => (showBlindBadge() ? 46 : 0);
                  const promptMaxW = () => Math.max(0, leadingW() - tagEstW() - blindEstW() - 12);
                  const showPrompt = () => Boolean(prompt()) && promptMaxW() >= 44;
                  return (
                    <View
                      class="flex-row items-center gap-2 min-w-0 shrink overflow-hidden px-0.5"
                      style={{ maxWidth: leadingW(), opacity: nativeRaceTitle() ? 0.001 : 1 }}
                    >
                      <View class="min-w-0 shrink flex-row items-center gap-1.5 overflow-hidden">
                        <View
                          class="size-1.5 rounded-full shrink-0"
                          classList={{
                            "bg-accent": anyRunning(),
                            "bg-live": !anyRunning() && race().status === "promoted",
                            "bg-muted-foreground": !anyRunning() && race().status !== "promoted",
                          }}
                        />
                        <Text
                          class={`min-w-0 shrink overflow-hidden text-foreground ${CTRL} tabular-nums line-clamp-1 font-[${token("weight-emphasis")}]`}
                          style={{ maxWidth: Math.max(0, leadingW() - 14) }}
                        >
                          {compactTag()}
                        </Text>
                      </View>
                      <If when={showBlindBadge()}>
                        <View class="shrink-0 rounded bg-selection-row px-1.5 py-0.5">
                          <Text class={`text-foreground ${CAP} font-[${token("weight-emphasis")}]`}>Blind</Text>
                        </View>
                      </If>
                      <If when={showPrompt()}>
                        <Text
                          class={`min-w-0 shrink overflow-hidden text-muted-foreground ${CTRL} line-clamp-1`}
                          style={{ maxWidth: promptMaxW() }}
                        >
                          {prompt()}
                        </Text>
                      </If>
                    </View>
                  );
                }}
              </ScreenTrackedHeader>

              <Each of={race().candidates} key={(c) => `${race().raceId}:${c.candidateId}`}>
                {(cand, idx) => {
                  const cx = () => rl().startX + idx() * (rl().candW + RACE_CANDIDATE_GAP);
                  const running = () => cand().status === "running";
                  const failed = () => cand().status === "failed";
                  const winner = () => race().status === "promoted" && race().winnerCandidateId === cand().candidateId;
                  const display = () => formatCandidateDisplay(race(), cand(), idx(), modelsForHarness(cand().harness));
                  const elapsed = () => formatElapsedMs(cand().elapsedMs);
                  const audit = () => formatCandidateAudit(cand().auditErrors, cand().auditWarnings);
                  const settledCandW = () => rl().candW * props.camera.viewportCamera().zoom;
                  const showEffort = () => !display().blinded && Boolean(display().effort) && settledCandW() >= 150;
                  const showElapsed = () => Boolean(elapsed()) && settledCandW() >= 210;
                  const showAudit = () =>
                    !running() && !failed() && cand().status !== "ready" &&
                    (cand().auditErrors > 0 ? settledCandW() >= 260 : settledCandW() >= 340);

                  return (
                    <>
                      <ScreenTrackedBeam camera={props.camera} active={running() && !dragged()} docX={cx()} docY={rl().rowY} width={rl().candW} height={rl().candH} radius={6} testID={`race-working-beam-${cand().candidateId}`} />
                      <ScreenTrackedHeader
                        camera={props.camera} docX={cx()} docY={rl().rowY} docW={rl().candW}
                        yOffset={28} height={24} fadeStart={72} fadeSpan={28} forceOpaque={anyRunning()} interactiveMinW={96}
                        drag={dragged() ? dragAnim : undefined} testID={`canvas-race-header-${cand().candidateId}`} wrapTestId
                        class=""
                        trailingFadeStart={128}
                        trailingReserve={54}
                        trailingSlotW={58}
                        renderTrailing={() => (
                          <RaceCandidateActions
                            slug={props.slug}
                            race={race()}
                            candidate={cand()}
                            index={idx()}
                            onCanvas
                            compact
                            onHoverTooltip={tooltip.show}
                            onLeaveTooltip={tooltip.hide}
                          />
                        )}
                      >
                        {(leadingW) => (
                          <View class="flex-row items-center gap-1.5 min-w-0 shrink overflow-hidden px-0.5" style={{ maxWidth: leadingW() }}>
                            <If
                              when={display().blinded}
                              else={
                                <View class="shrink-0">
                                  <HarnessBadgeIcon
                                    harness={harnessIconId(cand().harness)}
                                    badge={customHarnessBadge(cand().harness)}
                                    size={12.5}
                                  />
                                </View>
                              }
                            >
                              <View class="size-4 shrink-0 items-center justify-center rounded-full bg-selection-row">
                                <Text class={`text-foreground text-[10px]/[12px] tabular-nums font-[${token("weight-emphasis")}]`}>
                                  {display().letter}
                                </Text>
                              </View>
                            </If>
                            <If when={running()}>
                              <FrameWorkingIndicator active width={14} />
                            </If>
                            <View
                              class="flex-row items-center gap-1.5 min-w-0 shrink overflow-hidden"
                              style={{ opacity: nativeRaceTitle() ? 0.001 : 1 }}
                            >
                              <Text
                                class={`min-w-0 shrink overflow-hidden ${CTRL} line-clamp-1`}
                                classList={{
                                  "text-accent": winner(),
                                  "text-destructive": failed() && !winner(),
                                  "text-foreground": !winner() && !failed(),
                                }}
                                style={{
                                  maxWidth: Math.max(0, leadingW() - 22),
                                  fontWeight: winner() ? token("weight-emphasis") : undefined,
                                }}
                              >
                                {display().primary}
                              </Text>
                              <If when={showEffort()}>
                                <Text class={`shrink-0 text-muted-foreground/65 ${CAP} line-clamp-1`}>
                                  {display().effort ?? ""}
                                </Text>
                              </If>
                              <If when={showElapsed()}>
                                <Text class={`shrink-0 text-muted-foreground ${CAP} tabular-nums`}>
                                  {elapsed() ?? ""}
                                </Text>
                              </If>
                              <If when={showAudit()}>
                                <Text
                                  class={`shrink-0 ${CAP} tabular-nums`}
                                  classList={{
                                    "text-live": audit().tone === "live",
                                    "text-destructive": audit().tone === "destructive",
                                    "text-muted-foreground": audit().tone === "muted",
                                  }}
                                >
                                  {audit().text}
                                </Text>
                              </If>
                              <If when={winner()}>
                                <Text class={`shrink-0 text-live ${CAP} font-[${token("weight-emphasis")}]`}>
                                  Active
                                </Text>
                              </If>
                            </View>
                          </View>
                        )}
                      </ScreenTrackedHeader>
                    </>
                  );
                }}
              </Each>
            </>
          );
        }}
      </Each>
      <CanvasHeaderTooltipView state={tooltip.active} />
    </View>
  );
}
