import {
  batch, cleanup as onCleanup, colorScheme, computed, effect, Image, signal, Text, token,
  untracked, View, WebView, type PixelSize, type Point, type WebViewRef,
} from "nsh";
import { nativePrepareCanvasFileDrops } from "../bridge/core";
import {
  activeFrameId, canvasSelectionRevision, copiedFramePresentations, customHarnessBadge, deletePickedElement, framePreviewUrl,
  handleWebViewBridgeMessage, harnessIconId, hasSelectedLayer, isDeviceChromeEnabled, isDomInlineEditing,
  layersForFrame, localFrameHtml, modelsForHarness, raceCandidatePreviewUrl, setActiveCommentId,
  setActiveFrameId, setPendingCommentPin, squadPlayerForFrame, visibleCursorTargetsForFrame,
} from "../store";
import type { AgentCanvasPhase } from "../store/agent";
import { frameThumbnailUrl, latestFrameThumbnailUrl, scheduleFrameSnapshotCapture, snapshotRevisionForPreview } from "../store/index";
import { raceThumbnailUrl, scheduleRaceSnapshotCapture } from "../store/snapshots";
import type { CanvasReference, DesignFrame } from "../types";
import { HarnessBadgeIcon, isMacOs, isWindowsOs, UiIcon, SQUIRCLE } from "../ui";
import { chromeOffsets } from "../ui/device-catalog";
import { AgentCanvasCursor } from "./AgentCanvasCursor";
import { CommentPinList, type NumberedComment } from "./CanvasCommentLayer";
import { CanvasFrameTiles } from "./CanvasFrameTiles";
import type { CanvasPointerController, RectBox } from "./canvas-pointer";
import { RACE_CANDIDATE_GAP, type CanvasRaceLayout, type CanvasVectorStage } from "./canvas-vector-stage";
import { DeviceChromeShell } from "./DeviceChromeShell";
import { isStylesheetOnlyUrlChange, trackFramePaint } from "./frame-paint";
import { RaceBuildingShimmer } from "./FrameWorkingIndicator";
import { formatCandidateDisplay } from "./race-format";
import { syncFrameWebViewConfig, type WorkspaceCamera } from "./workspace-camera";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";
export const WINDOWS_WEBVIEW2_NOTICE =
  "Microsoft Edge WebView2 Runtime is required to render live frames on Windows";

export function isWindowsWebView2UnavailableError(
  err?: { code?: string; message?: string } | null,
  os?: string,
): boolean {
  return isWindowsOs(os) && err?.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";
}

function WebView2UnavailableNotice(props: { testID?: string }) {
  return (
    <View
      testID={props.testID}
      class="absolute inset-0 z-20 items-center justify-center bg-card/95 p-6 pointer-events-none"
    >
      <View class={`max-w-72 items-center gap-2 rounded-xl border border-hairline bg-popover px-4 py-3 shadow-sm ${SQUIRCLE}`}>
        <UiIcon name="AlertTriangle" size={18} tone="destructive" />
        <Text class={`text-foreground text-center ${CTRL} font-[${token("weight-emphasis")}]`}>
          {WINDOWS_WEBVIEW2_NOTICE}
        </Text>
        <Text class={`text-muted-foreground text-center ${CAP}`}>
          Install Microsoft Edge WebView2 Runtime and restart Lane.
        </Text>
      </View>
    </View>
  );
}
const CORNER_POSITIONS = [
  "-left-[3.5px] -top-[3.5px]", "-right-[3.5px] -top-[3.5px]",
  "-left-[3.5px] -bottom-[3.5px]", "-right-[3.5px] -bottom-[3.5px]",
] as const;

const STATUS_LABELS: Record<DesignFrame["status"], string> = { approved: "Approved", rejected: "Rejected", draft: "Draft" };
const statusLabel = (s: DesignFrame["status"]) => STATUS_LABELS[s] ?? "Draft";
export function formatRaceStatusChipLabel(status: string, _activity?: string | null, hasLivePreview = false): string {
  if (status === "running") {
    return hasLivePreview ? "Refining screen..." : "Building screen...";
  }
  if (status === "ready") return "Ready to race";
  if (status === "failed") return "Run failed";
  return "Loading preview...";
}

function RaceStatusPillChip(props: {
  harness: string;
  blinded: boolean;
  letter: string;
  label: string;
  failed: boolean;
  wide: boolean;
  testID?: string;
}) {
  const dark = () => colorScheme() === "dark";
  return (
    <View
      testID={props.testID}
      class="flex-row items-center rounded-full border border-hairline pointer-events-none"
      classList={{
        "bg-card/98 shadow-[0_8px_28px_rgba(0,0,0,0.08)]": !dark(),
        "bg-popover/95 border-border/80 shadow-[0_8px_28px_rgba(0,0,0,0.38)]": dark(),
        "h-13 px-6 gap-3": props.wide,
        "h-11 px-5 gap-2.5": !props.wide,
      }}
    >
      <If
        when={props.blinded}
        else={
          <View class="shrink-0">
            <HarnessBadgeIcon
              harness={harnessIconId(props.harness)}
              badge={customHarnessBadge(props.harness)}
              size={props.wide ? 20 : 17}
            />
          </View>
        }
      >
        <View
          class="shrink-0 items-center justify-center rounded-full bg-selection-row"
          classList={{ "size-6": props.wide, "size-5": !props.wide }}
        >
          <Text class={`text-foreground text-[12px]/[14px] tabular-nums font-[${token("weight-emphasis")}]`}>
            {props.letter}
          </Text>
        </View>
      </If>
      <Text
        class={`line-clamp-1 font-[${token("weight-emphasis")}]`}
        classList={{
          "text-[17px]/[22px]": props.wide,
          "text-[15px]/[19px]": !props.wide,
          "text-destructive": props.failed,
          "text-foreground/75": !props.failed,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}
const sameSize = (a: Pick<DesignFrame, "width" | "height">, b: Pick<DesignFrame, "width" | "height">) => a.width === b.width && a.height === b.height;
const latestOrRevThumb = (slug: string, f: DesignFrame, rev: string | null, theme: string, tier: "hi" | "lo") =>
  (rev ? frameThumbnailUrl(slug, f, rev, theme, tier) : null) ?? latestFrameThumbnailUrl(slug, f, theme, tier);

function resolveFrameThumb(
  slug: string,
  frame: DesignFrame,
  rev: string | null,
  theme: string,
  byId: Map<string, DesignFrame>,
  tier: "hi" | "lo",
) {
  const copy = copiedFramePresentations.get(frame);
  const m = /^(.*)-copy(?:-\d+)?$/.exec(frame.id);
  const persisted = m?.[1] ? (byId.get(m[1]) ?? null) : null;
  const persistedClone = Boolean(persisted);
  if (copy?.sourceRevision && rev === copy.revision && sameSize(frame, copy.source)) {
    const thumb = frameThumbnailUrl(slug, copy.source, copy.sourceRevision, theme, tier);
    if (thumb) return { url: thumb, persistedClone };
  }
  const own = latestOrRevThumb(slug, frame, rev, theme, tier);
  if (own) return { url: own, persistedClone };
  const src = copy?.source ?? persisted;
  const stale = Boolean(copy && (!copy.sourceRevision || (copy.revision !== null && rev !== copy.revision)));
  if (!src || !sameSize(frame, src) || stale) return { url: null, persistedClone };
  const p = framePreviewUrl(slug, src.file);
  return { url: latestOrRevThumb(slug, src, p ? snapshotRevisionForPreview(p) : null, theme, tier), persistedClone };
}

function isUnpresentedCopy(frame: DesignFrame): boolean {
  const copy = copiedFramePresentations.get(frame);
  return Boolean(copy && !copy.presented());
}

function artboardSurfaceBg(
  transparent: boolean,
  background: string | null | undefined,
  ready: boolean,
  thumbUrl: string | null,
): string | undefined {
  if (transparent) return "transparent";
  return background ?? (!ready && thumbUrl ? token("canvas") : undefined);
}

function shouldRenderAgentCursor(
  slug: string,
  frameId: string,
  isWorking: boolean,
  allowSingleCursor: boolean | undefined,
): boolean {
  if (!isWorking && visibleCursorTargetsForFrame(slug, frameId, false).length === 0) return false;
  return Boolean(squadPlayerForFrame(slug, frameId)) || (allowSingleCursor ?? true);
}

export function CanvasFrameArtboard(props: {
  slug: string; frame: DesignFrame; camera: WorkspaceCamera; pointer: CanvasPointerController; stage: CanvasVectorStage;
  foreground: () => boolean; isRustSource: () => boolean; sampleWebViewAvailable: () => boolean; metalBackdrop?: () => boolean;
  suppressLiveWebViews?: () => boolean; onWebViewRuntimeUnavailable?: () => void;
  currentTool: () => string; activePageId: () => string; activeFrameId: () => string | null;
  isTurnBusy: () => boolean; isSelected: () => boolean; isWorking: () => boolean;
  framesById: () => Map<string, DesignFrame>; comments: () => ReadonlyArray<NumberedComment>;
  webViewRefs: Record<string, WebViewRef | undefined>; liveElementDeletes: Map<string, (selector: string) => void>;
  frameWebViewConfig: () => { allowScroll: boolean; pick: boolean; theme: string; pauseMotion?: boolean };
  onSendLayerPick: (frameId: string) => void; onDeleteElement: (id: string, selector: string, selectors?: string[]) => void;
  onDeleteFrame: () => void; onContextMenu: (frame: DesignFrame, pos: Point) => void;
  onUndo?: () => void; onRedo?: () => void; onDuplicate?: () => void; onInlineEditEnd?: () => void;
}) {
  const dragged = computed(() => props.pointer.draggedFrameIdSet().has(props.frame.id));
  const liveUrl = computed<string | null>((prev) => (props.isRustSource() ? framePreviewUrl(props.slug, props.frame.file, prev) : null));
  const hasSample = () => !props.isRustSource() && props.sampleWebViewAvailable();
  const sampleHtml = computed(() => (hasSample() ? localFrameHtml(props.slug, props.frame, colorScheme()) : undefined));
  const mountWebView = computed(() =>
    !props.suppressLiveWebViews?.() && (Boolean(liveUrl()) || hasSample()) && props.stage.shouldMountLiveWebView(props.frame),
  );
  const webViewUnavailable = signal(false);
  const rev = computed(() => { const u = liveUrl(); return u ? snapshotRevisionForPreview(u) : null; });
  const thumbTier = () => (props.metalBackdrop?.() && props.frame.height > 1600 ? "lo" as const : "hi" as const);
  const thumbInfo = computed(() => resolveFrameThumb(props.slug, props.frame, rev(), colorScheme(), props.framesById(), thumbTier()));
  const thumbUrl = () => thumbInfo().url;
  const copy = () => copiedFramePresentations.get(props.frame);

  effect(() => { const r = rev(); if (props.metalBackdrop?.() && thumbInfo().persistedClone && r && !thumbUrl()) scheduleFrameSnapshotCapture(props.slug, props.frame.id, r, colorScheme()); });

  const paint = trackFramePaint();
  const adopted = signal<{ url: string; source: string } | null>(null);
  const decoded = signal<string | null>(null);
  const webViewSrc = computed<string | null>((prevSrc) => {
    const next = liveUrl();
    const e = adopted();
    if (e?.url === next) return e.source;
    const painted = paint.painted();
    if (prevSrc && painted && next && isStylesheetOnlyUrlChange(painted, next)) return prevSrc;
    return next;
  });
  const isStylesheetSyncing = () => {
    const painted = paint.painted();
    const next = liveUrl();
    return Boolean(painted && next && isStylesheetOnlyUrlChange(painted, next));
  };
  const ready = () => !(liveUrl() || sampleHtml()) || paint.painted() === (liveUrl() ?? sampleHtml());
  const hideWebViewWhileLoading = () =>
    !ready() && !isStylesheetSyncing() &&
    (paint.painted() === null || metalCoversFrame() || (thumbUrl() !== null && decoded() === thumbUrl()));
  const offsets = () => chromeOffsets(props.frame, isDeviceChromeEnabled());
  const metalCoversFrame = () => Boolean(props.metalBackdrop?.()) && !dragged() && !isUnpresentedCopy(props.frame);
  // Keep DeviceChromeShell outer/inner backdrops transparent whenever Metal paints them underneath
  // so VectorStage (layered between Metal and canvas-world) shows through cleanly beneath iOS
  // status bars, Dynamic Island, home indicators, comment pins, and selection rings with zero flash.
  const transparentSurface = () => metalCoversFrame();
  let applyingDelete = false;

  effect(() => {
    const c = copy();
    if (c && !c.presented() && (!mountWebView() || ready() || (thumbUrl() !== null && decoded() === thumbUrl()))) c.presented.set(true);
  });

  return (
    <View
      style={{
        position: "absolute", left: props.camera.docToWorldX(props.frame.x), top: props.camera.docToWorldY(props.frame.y),
        ...(isUnpresentedCopy(props.frame) ? { width: 0, height: 0, overflow: "hidden" } : {}),
        transform: dragged() ? [{ translateX: props.pointer.dragDxAnim }, { translateY: props.pointer.dragDyAnim }] : undefined,
      }}
    >
      <DeviceChromeShell
        frame={props.frame}
        chromeOn={isDeviceChromeEnabled()}
        isSelected={props.isSelected()}
        transparentSurface={transparentSurface()}
      >
        <View
          class="overflow-hidden relative"
          classList={{ "bg-card": !transparentSurface() }}
          style={{
            width: props.frame.width,
            height: props.frame.height,
            backgroundColor: artboardSurfaceBg(transparentSurface(), props.frame.background, ready(), thumbUrl()),
          }}
        >
          <If
            when={mountWebView()}
            else={
              <View
                role="button" accessibilityLabel={props.frame.title}
                onWheel={props.camera.onViewportWheel} onPinch={props.camera.onViewportPinch}
                onPress={() => { if (!props.pointer.wasRecentDrag(100) && !props.pointer.wasRecentAdditivePress(240)) setActiveFrameId(props.frame.id); }}
                onPressDown={(e) => props.pointer.startFrameSurfacePressDown(props.frame, e.pagePosition, e.position, e.modifiers)}
                onContextMenu={(e) => props.onContextMenu(props.frame, e.pagePosition)}
                class="flex-1 justify-between p-6" classList={{ "bg-card": !thumbUrl() && !transparentSurface() }}
              >
                <If when={!thumbUrl() && !liveUrl()}>
                  <View class="gap-1">
                    <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}>{props.frame.title}</Text>
                    <Text class={`text-muted-foreground ${CAP} line-clamp-1`}>{props.frame.file}</Text>
                  </View>
                  <View class="flex-row items-center justify-between">
                    <Text class={`text-muted-foreground ${CAP}`}>{props.frame.profile}</Text>
                    <Text class={CTRL} classList={{ "text-live": props.frame.status === "approved", "text-destructive": props.frame.status === "rejected", "text-muted-foreground": props.frame.status === "draft" }}>
                      {statusLabel(props.frame.status)}
                    </Text>
                  </View>
                </If>
              </View>
            }
          >
            {() => {
              const fid = props.frame.id;
              let savedEditRev: string | null = null;
              props.liveElementDeletes.set(fid, (selector) => {
                if (applyingDelete) return;
                const ref = props.webViewRefs[fid], prev = liveUrl(), r = savedEditRev ?? rev(), src = webViewSrc();
                if (!ref || !prev || !r || !src || !ready()) { deletePickedElement(props.slug, fid, selector); return; }
                deletePickedElement(props.slug, fid, selector, {
                  revision: r,
                  didCommit: (nextRev) => {
                    savedEditRev = null;
                    const next = new URL(prev); next.searchParams.set("v", nextRev); next.searchParams.set("theme", colorScheme());
                    const edit = { url: next.href, source: src };
                    applyingDelete = true; adopted.set(edit); paint.present(next.href);
                    const reload = () => { if (adopted() === edit) batch(() => { paint.reset(); adopted.set(null); }); };
                    void ref.evaluate(`window.__laneRemoveSavedElement(${JSON.stringify(selector)}, ${JSON.stringify(prev)}, ${JSON.stringify(next.href)})`, { timeout: 1000 })
                      .then(({ value }) => { if (value !== true) reload(); }, reload).finally(() => { applyingDelete = false; });
                  },
                });
              });
              onCleanup(() => { props.liveElementDeletes.delete(fid); delete props.webViewRefs[fid]; adopted.set(null); paint.reset(); });
              effect(() => {
                const next = liveUrl();
                const prev = paint.painted();
                const ref = props.webViewRefs[fid];
                const src = untracked(webViewSrc);
                if (!next || !prev || !src || !ref || !isStylesheetOnlyUrlChange(prev, next)) return;
                const edit = { url: next, source: src };
                adopted.set(edit);
                paint.present(next);
                const fallbackReload = () => {
                  if (adopted() === edit) batch(() => { paint.reset(); adopted.set(null); });
                };
                void ref
                  .evaluate(`window.__laneSyncSystemStylesheets?.(${JSON.stringify(next)})`, { timeout: 1500 })
                  .then(({ value }) => { if (value !== true) fallbackReload(); }, fallbackReload);
              });
              effect(() => { const r = rev(); if (props.metalBackdrop?.() && r && ready()) scheduleFrameSnapshotCapture(props.slug, fid, r, colorScheme()); });
              return (
                <View testID={`frame-view-visible-${fid}`} class="flex-1">
                  <WebView
                    testID={`frame-webview-${fid}`} ref={(r) => { props.webViewRefs[fid] = r; }}
                    src={webViewSrc() ?? undefined} html={sampleHtml()} allowNavigation={["127.0.0.1", "localhost"]}
                    scrollable={props.currentTool() === "play"}
                    style={{ opacity: hideWebViewWhileLoading() ? 0.001 : 1 }}
                    onLoad={(e) => {
                      if (adopted()?.url !== e.url) { savedEditRev = null; adopted.set(null); }
                      const ref = props.webViewRefs[fid];
                      syncFrameWebViewConfig(ref, props.frameWebViewConfig());
                      props.stage.unlock120Hz();
                      nativePrepareCanvasFileDrops();
                      ref?.injectJavaScript(`window.__laneClearSelection?.(${canvasSelectionRevision()});`);
                      props.onSendLayerPick(fid);
                      props.pointer.flushPendingMarquee(fid);
                      void paint.didLoad(ref, liveUrl(), e.url, sampleHtml()).then(() => {
                        if (props.stage.shouldPauseWebViewNow(fid)) ref?.injectJavaScript("window.__laneSetCanvasPaused?.(true);");
                      });
                    }}
                    onError={(e) => {
                      if (isWindowsWebView2UnavailableError(e)) {
                        webViewUnavailable.set(true);
                        props.onWebViewRuntimeUnavailable?.();
                      }
                      if (!thumbUrl() || decoded() !== thumbUrl()) paint.present(liveUrl() ?? sampleHtml() ?? null);
                    }}
                    onMessage={(e: { data?: string }) => {
                      if (typeof e?.data !== "string") return;
                      if (props.foreground() && props.camera.handleFrameInput(e.data, () => ({ x: props.camera.docToWorldX(props.frame.x) + offsets().padLeft, y: props.camera.docToWorldY(props.frame.y) + offsets().padTop }))) return;
                      const cb = {
                        kind: "canvas" as const,
                        deleteElement: props.onDeleteElement,
                        deleteFrame: props.onDeleteFrame,
                        didSaveEdit: (r: string) => { savedEditRev = r; },
                        onUndo: props.onUndo,
                        onRedo: props.onRedo,
                        onDuplicate: props.onDuplicate,
                        onInlineEditEnd: props.onInlineEditEnd,
                      };
                      if (!props.stage.deferLayersIfGesturing(fid, e.data, cb)) handleWebViewBridgeMessage(props.slug, e.data, fid, cb);
                    }}
                    class="flex-1"
                  />
                </View>
              );
            }}
          </If>

          <If when={!metalCoversFrame() || (mountWebView() && !ready())}>
            <CanvasFrameTiles
              slug={props.slug} testIDPrefix={`frame-thumbnail-${props.frame.id}`}
              baseUrl={() => (mountWebView() && ready() && !props.stage.isStageCoveringFrame(props.frame.id) ? null : thumbUrl())} active={props.foreground}
              suppressTiles={() => Boolean(props.metalBackdrop?.()) || (mountWebView() && ready() && !props.stage.isStageCoveringFrame(props.frame.id))}
              frameX={() => props.frame.x} frameY={() => props.frame.y} width={() => props.frame.width} height={() => props.frame.height}
              camera={props.camera.liveTileCamera} onBaseLoad={(url) => decoded.set(url)}
            />
          </If>

          <If when={webViewUnavailable()}>
            <WebView2UnavailableNotice testID={`frame-webview2-notice-${props.frame.id}`} />
          </If>

          <If when={mountWebView() && props.currentTool() === "select" && (isMacOs() || !(isDomInlineEditing() && activeFrameId() === props.frame.id))}>
            <View
              testID={
                isDomInlineEditing() && activeFrameId() === props.frame.id
                  ? `frame-inline-edit-overlay-${props.frame.id}`
                  : `frame-pick-overlay-${props.frame.id}`
              }
              accessibilityLabel={liveUrl() ? `Pick element in ${props.frame.title}` : `Select ${props.frame.title}`}
              class="absolute cursor-default inset-0" style={{ zIndex: 5 }}
              onWheel={props.camera.onViewportWheel} onPinch={props.camera.onViewportPinch} onPress={() => {}}
              onMouseMove={(e) => props.pointer.onFramePickMove(props.frame, e.pagePosition, e.position, Boolean(e.modifiers?.alt))}
              onMouseUp={() => { props.pointer.onUp({ triggerClick: true }); }}
              onMouseLeave={() => props.pointer.onFramePickLeave(props.frame.id)}
              onPressDown={(e) => props.pointer.startFramePickPressDown(props.frame, e.pagePosition, e.position, e.modifiers)}
            />
          </If>

          <If when={props.currentTool() === "comment"}>
            <View
              testID={`frame-comment-target-${props.frame.id}`} accessibilityLabel={`Drop comment pin on ${props.frame.title}`}
              class="absolute cursor-crosshair inset-0" style={{ zIndex: 6 }}
              onPressDown={(e) => {
                setActiveFrameId(props.frame.id); setActiveCommentId(null);
                setPendingCommentPin({
                  frameId: props.frame.id, pageId: props.activePageId(),
                  x: Math.round(Math.max(0, Math.min(1, e.position.x / Math.max(1, props.frame.width))) * 10000) / 10000,
                  y: Math.round(Math.max(0, Math.min(1, e.position.y / Math.max(1, props.frame.height))) * 10000) / 10000,
                });
              }}
            />
          </If>
          <CommentPinList pins={props.comments()} camera={props.camera} frame={props.frame} />
        </View>
      </DeviceChromeShell>

      <If when={props.isSelected() && !props.isWorking()}>
        <View
          testID={`frame-selection-ring-${props.frame.id}`}
          class={`border-[1.5px] border-accent absolute -top-px -right-px -bottom-px -left-px ${SQUIRCLE} pointer-events-none`}
          style={{ borderRadius: (isDeviceChromeEnabled() ? offsets().outerRadius : (props.frame.borderRadius ?? 2)) + 1 }}
        >
          <If when={!props.isTurnBusy() && !isDeviceChromeEnabled() && !hasSelectedLayer(props.frame.id)}>
            {CORNER_POSITIONS.map((pos, idx) => (
              <View
                testID={idx === 0 ? `frame-corner-handle-${props.frame.id}` : undefined}
                style={{ transform: [{ scale: props.camera.invZoomAnim }] }}
                class={`border-[1.5px] border-accent bg-card absolute size-[7px] rounded-[1.5px] origin-center ${pos}`}
              />
            ))}
          </If>
        </View>
      </If>
    </View>
  );
}

export function CanvasAgentCursorLayer(props: {
  slug: string;
  frames: () => ReadonlyArray<DesignFrame>;
  camera: WorkspaceCamera;
  pointer: CanvasPointerController;
  workingFrameIdSet: () => ReadonlySet<string>;
  activeSingleCursorFrameId: () => string | null;
  activeAgentLabel: () => string;
  activeAgentHarness?: () => string;
  agentActivity: () => { phase?: AgentCanvasPhase; action?: string } | null;
}) {
  return (
    <View
      testID="canvas-agent-cursor-layer"
      class="absolute inset-0 pointer-events-none"
      style={{ zIndex: 45, pointerEvents: "none" }}
    >
      <Each of={props.frames()} key={(f) => f.id}>
        {(frame) => {
          const isWorking = () => props.workingFrameIdSet().has(frame().id);
          const allowSingle = () => props.activeSingleCursorFrameId() === frame().id;
          const dragged = () => props.pointer.draggedFrameIdSet().has(frame().id);
          return (
            <If when={shouldRenderAgentCursor(props.slug, frame().id, isWorking(), allowSingle())}>
              {() => {
                const offsets = () => chromeOffsets(frame(), isDeviceChromeEnabled());
                const p = () => squadPlayerForFrame(props.slug, frame().id);
                return (
                  <View
                    testID={`frame-agent-cursor-${frame().id}`}
                    class="absolute pointer-events-none"
                    style={{
                      left: props.camera.docToWorldX(frame().x),
                      top: props.camera.docToWorldY(frame().y),
                      width: frame().width + offsets().padLeft + offsets().padRight,
                      height: frame().height + offsets().padTop + offsets().padBottom,
                      pointerEvents: "none",
                      transform: dragged()
                        ? [{ translateX: props.pointer.dragDxAnim }, { translateY: props.pointer.dragDyAnim }]
                        : undefined,
                    }}
                  >
                    <AgentCanvasCursor
                      active={isWorking()}
                      width={frame().width + offsets().padLeft + offsets().padRight}
                      height={frame().height + offsets().padTop + offsets().padBottom}
                      offsetX={offsets().padLeft}
                      offsetY={offsets().padTop}
                      frameId={frame().id}
                      layers={layersForFrame(props.slug, frame().id)}
                      agentKey={p()?.id ?? "primary-agent"}
                      label={p()?.label ?? props.activeAgentLabel()}
                      harness={p()?.harness ?? props.activeAgentHarness?.()}
                      color={p()?.color}
                      phase={p()?.phase ?? props.agentActivity()?.phase}
                      action={p()?.action ?? props.agentActivity()?.action}
                      targets={visibleCursorTargetsForFrame(props.slug, frame().id, isWorking())}
                      invZoomAnim={props.camera.invZoomAnim}
                      borderRadius={isDeviceChromeEnabled() ? offsets().outerRadius : (frame().borderRadius ?? 2)}
                    />
                  </View>
                );
              }}
            </If>
          );
        }}
      </Each>
    </View>
  );
}

export function CanvasRaceSectionArtboards(props: {
  slug: string; layout: CanvasRaceLayout; camera: WorkspaceCamera; pointer: CanvasPointerController;
  stage: CanvasVectorStage; foreground: () => boolean; isRustSource: () => boolean; metalBackdrop?: () => boolean;
  suppressLiveWebViews?: () => boolean; onWebViewRuntimeUnavailable?: () => void;
}) {
  const dragged = () => { const v = props.pointer.visual(); return v.kind === "race-drag" && v.raceId === props.layout.race.raceId; };
  const tf = () => (dragged() ? [{ translateX: props.pointer.dragDxAnim }, { translateY: props.pointer.dragDyAnim }] : undefined);

  return (
    <>
      <View
        testID={`canvas-race-section-${props.layout.race.raceId}`}
        onWheel={props.camera.onViewportWheel} onPinch={props.camera.onViewportPinch}
        onPressDown={(e) => props.pointer.startBackdropMarquee(e.pagePosition)}
        class={`absolute rounded-2xl ${SQUIRCLE} border border-hairline`}
        classList={{ "bg-field/35": !props.metalBackdrop?.() }}
        style={{
          left: props.camera.docToWorldX(props.layout.sectionX), top: props.camera.docToWorldY(props.layout.sectionY),
          width: props.layout.sectionW, height: props.layout.sectionH, cursor: dragged() ? "grabbing" : "default", transform: tf(),
        }}
      />
      <Each of={props.layout.race.candidates} key={(c) => `${props.layout.race.raceId}:${c.candidateId}`}>
        {(cand, idx) => {
          const cx = () => props.layout.startX + idx() * (props.layout.candW + RACE_CANDIDATE_GAP);
          const key = () => `${props.layout.race.raceId}:${cand().candidateId}`;
          const rev = () => cand().revision ?? 0;
          const display = () => formatCandidateDisplay(props.layout.race, cand(), idx(), modelsForHarness(cand().harness));
          const thumbTier = () => (props.metalBackdrop?.() && props.layout.candH > 1600 ? "lo" as const : "hi" as const);
          const thumb = computed(() =>
            props.isRustSource()
              ? raceThumbnailUrl(props.slug, props.layout.race.raceId, cand().candidateId, colorScheme(), props.layout.candW, props.layout.candH, thumbTier(), rev())
              : null,
          );
          const loaded = signal<string | null>(null);
          const running = () => cand().status === "running";
          const failed = () => cand().status === "failed";
          const showBuildingStage = () => running() && rev() === 0;
          const url = computed<string | null>((prev) =>
            !props.suppressLiveWebViews?.() && props.isRustSource() && !showBuildingStage() && props.stage.liveRaceCandidateKeys().has(key())
              ? raceCandidatePreviewUrl(props.slug, props.layout.race.raceId, cand().candidateId, props.layout.candFile, prev, `r${rev()}:${cand().status}`)
              : null,
          );
          effect(() => { if (!url()) loaded.set(null); });
          // Only let Metal cover this artboard when its exact revisioned snapshot actually exists on disk.
          const metalCoversCand = () =>
            Boolean(props.metalBackdrop?.()) && !dragged() && Boolean(thumb()) &&
            props.layout.race.status !== "running" && cand().status !== "running";
          const candReady = () => Boolean(url()) && loaded() === url();
          const transparentCand = () => metalCoversCand();
          const wideArtboard = () => props.layout.candW >= 800;
          const isWinner = () => props.layout.race.winnerCandidateId === cand().candidateId;
          const statusChipLabel = () => formatRaceStatusChipLabel(cand().status, cand().activity, candReady());
          return (
            <View testID={`canvas-race-frame-${cand().candidateId}`} class="absolute" style={{ left: props.camera.docToWorldX(cx()), top: props.camera.docToWorldY(props.layout.rowY), width: props.layout.candW, transform: tf() }}>
              <View class="relative overflow-hidden rounded-[6px]" classList={{ "bg-card": !transparentCand() }} style={{ width: props.layout.candW, height: props.layout.candH }}>
                <If
                  when={url()}
                  else={
                    <View class="relative flex-1" classList={{ "bg-card": showBuildingStage() || (!thumb() && !transparentCand()) }}>
                      <View
                        role="button" accessibilityLabel={`${display().accessibilityLabel} preview`}
                        onWheel={props.camera.onViewportWheel} onPinch={props.camera.onViewportPinch}
                        onPress={() => props.stage.focusedRaceCandidateKey.set(key())}
                        class="absolute inset-0"
                      />
                      <RaceBuildingShimmer
                        active={showBuildingStage()}
                        phaseOffset={idx() * 0.17}
                        testID={`race-building-shimmer-${cand().candidateId}`}
                      />
                      <If when={showBuildingStage() || !thumb()}>
                        <View class="absolute inset-0 items-center justify-center p-6 pointer-events-none">
                          <RaceStatusPillChip
                            harness={cand().harness}
                            blinded={display().blinded}
                            letter={display().letter}
                            label={statusChipLabel()}
                            failed={failed()}
                            wide={wideArtboard()}
                            testID={running() ? `race-progress-overlay-${cand().candidateId}` : undefined}
                          />
                        </View>
                      </If>
                    </View>
                  }
                >
                  {(u) => {
                    let raceWebRef: WebViewRef | undefined;
                    onCleanup(() => { raceWebRef = undefined; });
                    effect(() => {
                      const theme = colorScheme();
                      if (loaded() === u()) {
                        syncFrameWebViewConfig(raceWebRef, { allowScroll: false, pick: false, theme, pauseMotion: true });
                      }
                    });
                    return (
                      <>
                        <WebView
                          testID={`frame-webview-race-${props.layout.race.raceId}-${cand().candidateId}`}
                          ref={(r) => { raceWebRef = r; }}
                          src={u() || undefined} allowNavigation={["127.0.0.1", "localhost"]} scrollable={false}
                          style={{ opacity: loaded() === null && !candReady() ? 0.001 : 1 }}
                          onLoad={() => {
                            const theme = colorScheme();
                            syncFrameWebViewConfig(raceWebRef, { allowScroll: false, pick: false, theme, pauseMotion: true });
                            loaded.set(u() ?? null); props.stage.unlock120Hz();
                            nativePrepareCanvasFileDrops();
                            if (props.metalBackdrop?.() && props.layout.race.status !== "running" && cand().status !== "running") {
                              scheduleRaceSnapshotCapture(props.slug, props.layout.race.raceId, cand().candidateId, props.layout.candFile, theme, props.layout.candW, props.layout.candH, rev());
                            }
                          }}
                          onError={(e) => {
                            if (isWindowsWebView2UnavailableError(e)) props.onWebViewRuntimeUnavailable?.();
                          }}
                          onMessage={(e: { data?: string }) => {
                            if (typeof e?.data === "string") props.camera.handleFrameInput(e.data, () => ({ x: props.camera.docToWorldX(cx()), y: props.camera.docToWorldY(props.layout.rowY) }));
                          }}
                          class="flex-1"
                        />
                        <View
                          testID={`canvas-race-wheel-overlay-${cand().candidateId}`}
                          class="absolute inset-0 cursor-default"
                          onPress={() => props.stage.focusedRaceCandidateKey.set(key())}
                          onWheel={props.camera.onViewportWheel}
                          onPinch={props.camera.onViewportPinch}
                        />
                      </>
                    );
                  }}
                </If>
                <If when={!showBuildingStage() && (!metalCoversCand() || (Boolean(url()) && !candReady()))}>
                  <CanvasFrameTiles
                    slug={props.slug} testIDPrefix={`race-thumbnail-${cand().candidateId}`}
                    baseUrl={() => (candReady() && !props.stage.isStageCoveringFrame(`race:${props.layout.race.raceId}:${cand().candidateId}`) ? null : thumb())} active={props.foreground}
                    suppressTiles={() => Boolean(props.metalBackdrop?.()) || (candReady() && !props.stage.isStageCoveringFrame(`race:${props.layout.race.raceId}:${cand().candidateId}`))}
                    frameX={cx} frameY={() => props.layout.rowY} width={() => props.layout.candW} height={() => props.layout.candH}
                    camera={props.camera.liveTileCamera}
                  />
                </If>
                <If when={running() && !showBuildingStage()}>
                  <View
                    class="absolute inset-x-0 bottom-5 items-center pointer-events-none"
                    style={{ zIndex: 8 }}
                  >
                    <RaceStatusPillChip
                      harness={cand().harness}
                      blinded={display().blinded}
                      letter={display().letter}
                      label={statusChipLabel()}
                      failed={failed()}
                      wide={wideArtboard()}
                      testID={`race-progress-overlay-${cand().candidateId}`}
                    />
                  </View>
                </If>
                <View
                  class="absolute inset-0 rounded-[6px] pointer-events-none"
                  classList={{
                    "border-[1.5px] border-accent": isWinner(),
                    "border border-destructive/60": !isWinner() && failed(),
                    "border border-border": !isWinner() && !failed(),
                  }}
                />
              </View>
            </View>
          );
        }}
      </Each>
    </>
  );
}

export function CanvasReferenceCard(props: {
  refItem: CanvasReference; bounds: RectBox; imgUrl: string | null; camera: WorkspaceCamera;
  pointer: CanvasPointerController; isSelected: boolean; isDragged: boolean; isTurnBusy: boolean;
  onImageSize: (id: string, src: string, size: PixelSize) => void;
  onImageError: (id: string, url: string) => void; onContextMenu: (ref: CanvasReference, pos: Point) => void;
}) {
  const cursor = () => {
    if (props.isTurnBusy || props.refItem.locked) return "default";
    return props.isDragged ? "grabbing" : "grab";
  };
  return (
    <View
      testID={`canvas-ref-${props.refItem.id}`}
      onContextMenu={(e) => props.onContextMenu(props.refItem, e.pagePosition)}
      onPressDown={(e) => props.pointer.startRefPressDown(props.refItem, e.pagePosition, e.modifiers)}
      class="absolute"
      style={{
        left: props.camera.docToWorldX(props.bounds.x), top: props.camera.docToWorldY(props.bounds.y),
        width: props.bounds.width, height: props.bounds.height, cursor: cursor(),
        transform: props.isDragged ? [{ translateX: props.pointer.dragDxAnim }, { translateY: props.pointer.dragDyAnim }] : undefined,
      }}
    >
      <View class="relative flex-1 overflow-hidden bg-card items-center justify-center">
        <If
          when={props.imgUrl}
          else={
            <View class="items-center justify-center p-4 gap-1.5">
              <UiIcon name="Image" size={22} tone="muted-foreground" />
              <Text class={`text-foreground ${CTRL} line-clamp-2 text-center`}>{props.refItem.title}</Text>
              <Text class={`text-muted-foreground ${CAP} line-clamp-1 text-center`}>{props.refItem.app ?? "Local image"}</Text>
            </View>
          }
        >
          {(url) => (
            <Image
              src={url()}
              onLoad={({ size }) => { if (size.width > 0 && size.height > 0) props.onImageSize(props.refItem.id, props.refItem.src, size); }}
              onError={() => props.onImageError(props.refItem.id, url())}
              class="object-contain" style={{ width: props.bounds.width, height: props.bounds.height }}
            />
          )}
        </If>
        <View class="absolute inset-0 pointer-events-none" classList={{ "border-[1.5px] border-accent": props.isSelected, "border border-border": !props.isSelected }} />
      </View>
    </View>
  );
}
