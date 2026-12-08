import { colorScheme, computed, signal, Text, token, untracked, View, type AnimatedNode, type JSX, type Point } from "nsh";
import { Button, Input } from "nsh/base";
import {
  archiveRaceForProject, exportRaceCardForProject, harnessIconId, hasSelectedLayer, isDeviceChromeEnabled,
  openCompareModal, queueComposerInsert, removeCanvasReference, setActiveCommentId, setActiveFrameId,
  setRaceBlindModeForProject, setUiInputFocused, squadPlayerForFrame,
} from "../store";
import type { CanvasReference, DesignFrame } from "../types";
import { HarnessIcon, UiIcon, UiIconButton } from "../ui";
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

function clampLeadingMaxWidth(visualW: number, vpW: number, trailingReserve: number): number {
  const cap = Math.max(48, Math.floor(vpW));
  const raw = Math.min(cap, Math.floor(visualW)) - trailingReserve;
  return Math.max(48, Math.floor(raw / 16) * 16);
}

function makeZoomOpacity(zoomAnim: AnimatedNode, docW: number, fadeStart: number, fadeSpan: number): AnimatedNode {
  const safeW = Math.max(1, docW);
  const z0 = Math.max(0.0001, fadeStart / safeW);
  const z1 = Math.max(z0 + 0.0001, (fadeStart + Math.max(1, fadeSpan)) / safeW);
  return zoomAnim.interpolate({ inputRange: [z0, z1], outputRange: [0, 1], extrapolate: "clamp" });
}

function ScreenTrackedBeam(props: {
  camera: WorkspaceCamera; docX: number; docY: number; width: number; height: number;
  radius: number; active: boolean; color?: string; testID?: string;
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
  return <FrameWorkingBeam active={props.active} boxX={g().boxX} boxY={g().boxY} boxW={g().boxW} boxH={g().boxH} radius={g().radius} color={props.color} testID={props.testID} />;
}

/**
 * Zero-flash 120Hz canvas overlay header.
 *
 * Position and opacity are driven strictly by native AnimatedNodes (never rebasing
 * `left`/`top` on camera settle), and optional `trailing` controls ride their own
 * GPU right-edge transform (`zoomAnim * docW - trailingW`) with zero Yoga relayout
 * or icon remounting while zooming.
 */
function ScreenTrackedHeader(props: {
  camera: WorkspaceCamera; docX: number; docY: number; docW: number; yOffset: number;
  fadeStart: number; fadeSpan: number; forceOpaque?: boolean; interactiveMinW?: number;
  drag?: { dx: AnimatedNode; dy: AnimatedNode }; cursor?: "default" | "grab" | "grabbing";
  testID?: string; accessibilityLabel?: string; class: string;
  trailing?: JSX.Element; trailingFadeStart?: number; trailingReserve?: number;
  onPressDown?: (e: { pagePosition: Point; modifiers?: { platform?: boolean; shift?: boolean } }) => void;
  onPress?: () => void; onContextMenu?: (e: { pagePosition: Point }) => void;
  children: (leadingMaxW: () => number, settledW: () => number) => JSX.Element;
}) {
  const trailingW = signal(props.trailingReserve ?? 72);
  const anchor = computed(() => {
    void props.camera.initialCameraReady();
    const o = props.camera.worldOrigin();
    const wx = props.docX - o.x, wy = props.docY - o.y;
    // Read camera untracked so pan/zoom settle never rebases Yoga left/top or flashes headers.
    const cam = untracked(() => props.camera.viewportCamera());
    return {
      wx,
      wy,
      left: Math.round(cam.panX + wx * cam.zoom),
      anchorY: Math.round(cam.panY + wy * cam.zoom),
    };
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
  // Read settled zoom for non-animated truncation widths so mid-zoom never churns Yoga layout.
  const settledW = computed(() => props.docW * props.camera.viewportCamera().zoom);
  const trailingMinW = props.trailingFadeStart ?? 120;
  const trailingVisible = computed(() => Boolean(props.trailing) && (props.forceOpaque || settledW() >= trailingMinW));
  const leadingMaxW = computed(() => {
    const reserve = trailingVisible() ? (trailingW() + 10) : 4;
    return clampLeadingMaxWidth(settledW(), props.camera.viewportSize().width, reserve);
  });
  const trailingOpacity = computed<number | AnimatedNode>(() =>
    makeZoomOpacity(props.camera.zoomAnim, props.docW, trailingMinW, 28),
  );
  const trailingTransform = computed(() => [
    { translateX: props.camera.zoomAnim.mul(props.docW).sub(trailingW()) },
  ]);
  const pointerEvents = () => {
    if (props.interactiveMinW === undefined) return undefined;
    return props.forceOpaque || settledW() >= props.interactiveMinW ? "auto" : "none";
  };

  const hostWidth = computed(() =>
    props.trailing ? Math.max(48, Math.min(Math.ceil(settledW()), Math.max(48, Math.floor(props.camera.viewportSize().width)))) : undefined,
  );

  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onContextMenu={props.onContextMenu}
      onPressDown={props.onPressDown}
      onPress={props.onPress}
      class={props.class}
      style={{
        left: anchor().left,
        top: anchor().anchorY - props.yOffset,
        width: hostWidth(),
        overflow: "visible",
        opacity: opacity(),
        pointerEvents: pointerEvents(),
        cursor: props.cursor,
        transform: transform(),
      }}
    >
      <View class="h-full flex-row items-center overflow-hidden" style={{ maxWidth: leadingMaxW() }}>
        {props.children(leadingMaxW, settledW)}
      </View>
      <If when={Boolean(props.trailing)}>
        <View
          onLayout={(e) => {
            const next = Math.ceil(e.bounds.size.width);
            if (next > 0 && Math.abs(next - trailingW()) >= 2) trailingW.set(next);
          }}
          class="absolute top-0 left-0 h-full flex-row items-center"
          style={{
            opacity: trailingOpacity(),
            pointerEvents: trailingVisible() ? "auto" : "none",
            cursor: "default",
            transform: trailingTransform(),
          }}
        >
          {props.trailing}
        </View>
      </If>
    </View>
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
                class="bg-measure px-1.5 py-0.5 absolute rounded-sm corner-squircle origin-center"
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
  isTurnBusy: () => boolean; isRustReady: () => boolean; currentTool: () => string;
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
  const marqueeBox = () => { const v = props.pointer.visual(); return v.kind === "marquee" ? v.rect : null; };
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

  return (
    <View class="absolute inset-0" style={{ pointerEvents: "box-none", opacity: props.isRustReady() ? 1 : 0 }}>
      <If when={marqueeBox()}>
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
          return (
            <ScreenTrackedHeader
              camera={props.camera} docX={b().x} docY={b().y} docW={b().width}
              yOffset={24} fadeStart={28} fadeSpan={24} forceOpaque={isRefDragged(r())} interactiveMinW={34}
              drag={isRefDragged(r()) ? dragAnim : undefined} cursor={refCursor(r())}
              testID={`canvas-ref-header-${r().id}`}
              class="h-6 absolute z-10"
              trailingFadeStart={108}
              trailingReserve={84}
              trailing={
                <View class="flex-row items-center gap-0.5 shrink-0">
                  <UiIconButton icon="Eye" size={11} accessibilityLabel={`Preview ${r().title}`} tooltip="Preview full size" onPress={() => props.onPreviewReference(r())} class="size-5" />
                  <UiIconButton icon="SplitView" size={11} accessibilityLabel={`Compare ${r().title}`} tooltip="Compare" onPress={() => openCompareModal(r().id)} class="size-5" />
                  <UiIconButton icon="Paperclip" size={11} accessibilityLabel={`Attach ${r().title} to chat`} tooltip="Attach to chat" onPress={() => queueComposerInsert(`@ref:${r().id} (${r().title}) `)} class="size-5" />
                  <UiIconButton icon="Trash2" size={11} accessibilityLabel={`Remove ${r().title}`} tooltip="Remove reference" disabled={props.isTurnBusy()} onPress={() => removeCanvasReference(props.slug, r().id)} class="size-5" />
                </View>
              }
              onPressDown={(e) => props.pointer.startRefPressDown(r(), e.pagePosition, e.modifiers)}
            >
              {(leadingW) => (
                <Text class={`min-w-0 shrink overflow-hidden text-muted-foreground ${CTRL} line-clamp-1`} style={{ maxWidth: leadingW() }}>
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
              camera={props.camera} active docX={f().x} docY={f().y}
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
          const off = () => chromeOffsets(f(), isDeviceChromeEnabled());
          return (
            <ScreenTrackedHeader
              camera={props.camera} docX={f().x} docY={f().y} docW={f().width + off().padLeft + off().padRight}
              yOffset={FRAME_HEADER_HEIGHT} fadeStart={20} fadeSpan={20} forceOpaque={ren()} interactiveMinW={28}
              drag={drag() ? dragAnim : undefined} cursor={drag() ? "grabbing" : "default"}
              testID={`frame-header-${f().id}`} accessibilityLabel={`Frame ${f().title}`}
              class="absolute h-5.5 px-0.5"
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
                        style={{ maxWidth: Math.max(24, leadingW() - (props.isTurnBusy() ? 18 : 4)) }}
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
        <ScreenTrackedBeam camera={props.camera} active docX={0} docY={0} width={props.ghostWidth} height={props.ghostHeight} radius={2} testID="ghost-frame-working-beam" />
        <ScreenTrackedHeader
          camera={props.camera} docX={0} docY={0} docW={props.ghostWidth} yOffset={FRAME_HEADER_HEIGHT}
          fadeStart={20} fadeSpan={20} testID="ghost-frame-header"
          class="absolute h-5.5 px-0.5 pointer-events-none"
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
          const raceTag = () => {
            const n = rl().roundNumber;
            if (anyRunning()) return `Race ${n} · ${doneCount()}/${totalCount()}`;
            return rl().rowIndex === 0 && props.totalRaceCount() > 1 ? `Race ${n} · Latest` : `Race ${n}`;
          };

          return (
            <>
              <ScreenTrackedHeader
                camera={props.camera} docX={rl().sectionX} docY={rl().sectionY} docW={rl().sectionW}
                yOffset={30} fadeStart={36} fadeSpan={32} interactiveMinW={48}
                drag={dragged() ? dragAnim : undefined} cursor={dragged() ? "grabbing" : "grab"}
                testID={`canvas-race-row-${race().raceId}`}
                class="h-6 absolute"
                trailingFadeStart={150}
                trailingReserve={92}
                trailing={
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
                          tooltip="Hide model names (Blind arena)"
                          onPress={() => setRaceBlindModeForProject(props.slug, race().raceId, true, false)}
                          class="size-5 rounded hover:bg-field"
                        />
                      }
                    >
                      <Button
                        testID={`canvas-race-reveal-${race().raceId}`}
                        accessibilityLabel={`Reveal models for Race ${rl().roundNumber}`}
                        onPress={() => setRaceBlindModeForProject(props.slug, race().raceId, true, true)}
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
                        tooltip="Export shareable Race Card PNG"
                        onPress={() => exportRaceCardForProject(props.slug, race().raceId, colorScheme())}
                        class="size-5 rounded hover:bg-field"
                      />
                    </If>
                    <UiIconButton
                      icon="Archive"
                      size={11}
                      variant="ghost"
                      accessibilityLabel={`Hide Race ${rl().roundNumber} from canvas`}
                      tooltip="Hide from canvas (Archive)"
                      onPress={() => archiveRaceForProject(props.slug, race().raceId)}
                      class="size-5 rounded hover:bg-field"
                    />
                  </View>
                }
                onPressDown={(e) => props.pointer.startRacePressDown(race().raceId, e.pagePosition, rl().sectionX, rl().sectionY)}
              >
                {(leadingW) => (
                  <View class="flex-row items-center gap-2 min-w-0 px-0.5" style={{ maxWidth: leadingW() }}>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <View
                        class="size-1.5 rounded-full shrink-0"
                        classList={{
                          "bg-accent": anyRunning(),
                          "bg-live": !anyRunning() && race().status === "promoted",
                          "bg-muted-foreground": !anyRunning() && race().status !== "promoted",
                        }}
                      />
                      <Text class={`text-foreground ${CTRL} tabular-nums font-[${token("weight-emphasis")}]`}>
                        {raceTag()}
                      </Text>
                    </View>
                    <If when={blinded()}>
                      <View class="shrink-0 rounded bg-selection-row px-1.5 py-0.5">
                        <Text class={`text-foreground ${CAP} font-[${token("weight-emphasis")}]`}>Blind</Text>
                      </View>
                    </If>
                    <If when={Boolean(prompt())}>
                      <Text class={`min-w-0 shrink overflow-hidden text-muted-foreground ${CTRL} line-clamp-1`}>
                        {prompt()}
                      </Text>
                    </If>
                  </View>
                )}
              </ScreenTrackedHeader>

              <Each of={race().candidates} key={(c) => `${race().raceId}:${c.candidateId}`}>
                {(cand, idx) => {
                  const cx = () => rl().startX + idx() * (rl().candW + RACE_CANDIDATE_GAP);
                  const running = () => cand().status === "running";
                  const failed = () => cand().status === "failed";
                  const winner = () => race().status === "promoted" && race().winnerCandidateId === cand().candidateId;
                  const display = () => formatCandidateDisplay(race(), cand(), idx());
                  const elapsed = () => formatElapsedMs(cand().elapsedMs);
                  const audit = () => formatCandidateAudit(cand().auditErrors, cand().auditWarnings);
                  const settledCandW = () => rl().candW * props.camera.viewportCamera().zoom;
                  const showAudit = () => !running() && !failed() && cand().status !== "ready" && settledCandW() >= 240;

                  return (
                    <>
                      <ScreenTrackedBeam camera={props.camera} active={running() && !dragged()} docX={cx()} docY={rl().rowY} width={rl().candW} height={rl().candH} radius={6} testID={`race-working-beam-${cand().candidateId}`} />
                      <ScreenTrackedHeader
                        camera={props.camera} docX={cx()} docY={rl().rowY} docW={rl().candW}
                        yOffset={28} fadeStart={72} fadeSpan={28} forceOpaque={anyRunning()} interactiveMinW={96}
                        drag={dragged() ? dragAnim : undefined} testID={`canvas-race-header-${cand().candidateId}`}
                        class="h-6 absolute"
                        trailingFadeStart={128}
                        trailingReserve={96}
                        trailing={
                          <RaceCandidateActions
                            slug={props.slug}
                            race={race()}
                            candidate={cand()}
                            index={idx()}
                            onCanvas
                            compact={settledCandW() < 220}
                          />
                        }
                      >
                        {(leadingW) => (
                          <View class="flex-row items-center gap-1.5 min-w-0 px-0.5" style={{ maxWidth: leadingW() }}>
                            <If
                              when={display().blinded}
                              else={
                                <View class="shrink-0">
                                  <HarnessIcon harness={harnessIconId(cand().harness)} size={12} />
                                </View>
                              }
                            >
                              <View class="size-4 shrink-0 items-center justify-center rounded-full bg-selection-row">
                                <Text class={`text-foreground text-[10px]/[12px] tabular-nums font-[${token("weight-emphasis")}]`}>
                                  {display().letter}
                                </Text>
                              </View>
                            </If>
                            <Text
                              class={`min-w-0 shrink overflow-hidden ${CTRL} line-clamp-1`}
                              classList={{
                                "text-accent": winner(),
                                "text-destructive": failed() && !winner(),
                                "text-foreground": !winner() && !failed(),
                              }}
                              style={{ fontWeight: winner() ? token("weight-emphasis") : undefined }}
                            >
                              {display().primary}
                            </Text>
                            <If when={running()}>
                              <FrameWorkingIndicator active width={14} />
                            </If>
                            <If when={Boolean(elapsed())}>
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
    </View>
  );
}
