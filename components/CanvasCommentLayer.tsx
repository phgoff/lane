import { Text, View, type Signal } from "nsh";
import { Button } from "nsh/base";
import {
  activeCommentId, addCommentReply, askAgentAboutComment, deleteComment, deleteCommentReply,
  editComment, editCommentReply, fixCommentsWithAgent, isCommentBeingFixed, isDeviceChromeEnabled,
  pendingCommentPin, setActiveCommentId, setActiveFrameId, setPendingCommentPin,
  setUiInputFocused, toggleCommentResolved,
} from "../store";
import type { DesignComment, DesignFrame } from "../types";
import { chromeOffsets } from "../ui/device-catalog";
import { CommentCanvasPopover } from "./CommentCanvasPopover";
import type { WorkspaceCamera } from "./workspace-camera";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";

export interface NumberedComment { comment: DesignComment; number: number; }

export function CommentPinList(props: {
  pins: ReadonlyArray<NumberedComment>; camera: WorkspaceCamera; frame?: DesignFrame; activePageId?: string;
}) {
  const pendingDraft = () => {
    const p = pendingCommentPin();
    if (!p) return null;
    if (props.frame) return p.frameId === props.frame.id ? p : null;
    return p.frameId === null && p.pageId === props.activePageId ? p : null;
  };
  const pinPos = (x: number | null | undefined, y: number | null | undefined) =>
    props.frame
      ? { left: Math.round((x ?? 0.5) * props.frame.width), top: Math.round((y ?? 0.5) * props.frame.height) }
      : { left: props.camera.docToWorldX(x ?? 0), top: props.camera.docToWorldY(y ?? 0) };

  return (
    <>
      <Each of={props.pins} key={(item) => item.comment.id}>
        {(pin) => {
          const sel = () => activeCommentId() === pin().comment.id;
          const res = () => pin().comment.resolved;
          const pos = () => pinPos(pin().comment.x, pin().comment.y);
          return (
            <Button
              testID={`comment-pin-${pin().comment.id}`}
              accessibilityLabel={props.frame ? `Comment pin ${pin().number} on ${props.frame.title}` : `Canvas comment pin ${pin().number}`}
              onPress={() => { if (props.frame) setActiveFrameId(props.frame.id); setPendingCommentPin(null); setActiveCommentId(sel() ? null : pin().comment.id); }}
              class="size-6 items-center justify-center rounded-full border transition-transform duration-150 active:scale-[0.95] absolute origin-center shadow-[0_2px_8px_rgba(0,0,0,0.22)]"
              classList={{ "bg-accent border-accent-foreground": sel(), "bg-primary border-card": !sel() && !res(), "bg-muted border-border opacity-45": res() && !sel() }}
              style={{ left: pos().left, top: pos().top, zIndex: props.frame ? 6 : undefined, transform: [{ scale: props.camera.invZoomAnim }] }}
            >
              <Text class={`${CTRL} line-clamp-1 tabular-nums`} classList={{ "text-accent-foreground": sel(), "text-primary-foreground": !sel() && !res(), "text-muted-foreground": res() && !sel() }}>
                {String(pin().number)}
              </Text>
            </Button>
          );
        }}
      </Each>
      <If when={pendingDraft()}>
        {(pin) => (
          <View
            testID={props.frame ? `comment-pin-draft-${props.frame.id}` : undefined}
            class="size-6 items-center justify-center rounded-full border border-accent-foreground bg-accent absolute origin-center pointer-events-none shadow-[0_2px_10px_rgba(0,0,0,0.26)]"
            style={{ left: pinPos(pin().x, pin().y).left, top: pinPos(pin().x, pin().y).top, zIndex: props.frame ? 6 : undefined, transform: [{ scale: props.camera.invZoomAnim }] }}
          >
            <Text class={`text-accent-foreground ${CTRL}`}>+</Text>
          </View>
        )}
      </If>
    </>
  );
}

function pinScreenCoords(camera: WorkspaceCamera, frame: DesignFrame | null, x: number | null | undefined, y: number | null | undefined) {
  camera.commentCameraTick();
  const off = frame ? chromeOffsets(frame, isDeviceChromeEnabled()) : { padLeft: 0, padTop: 0 };
  const wx = frame ? camera.docToWorldX(frame.x) + off.padLeft + (x ?? 0.5) * frame.width : camera.docToWorldX(x ?? 0);
  const wy = frame ? camera.docToWorldY(frame.y) + off.padTop + (y ?? 0.5) * frame.height : camera.docToWorldY(y ?? 0);
  const vp = camera.viewportSize(), sx = camera.worldToScreenX(wx);
  const rawLeft = Math.round(sx + 18), maxLeft = Math.max(12, vp.width - 316);
  return {
    left: rawLeft > maxLeft ? Math.max(12, Math.min(maxLeft, Math.round(sx - 314))) : Math.max(12, rawLeft),
    top: Math.max(12, Math.min(Math.max(12, vp.height - 210), Math.round(camera.worldToScreenY(wy) - 12))),
  };
}

export function CommentPopoverHost(props: {
  slug: string; camera: WorkspaceCamera; activePageId: () => string; framesById: () => Map<string, DesignFrame>;
  visiblePinnedComments: () => ReadonlyArray<NumberedComment>; commentDraft: Signal<string>;
  onSubmitComment: () => void; agentBusy: () => boolean;
}) {
  const activeTarget = () => {
    const p = pendingCommentPin();
    if (p) return { kind: "create" as const, frameId: p.frameId, x: p.x, y: p.y };
    const id = activeCommentId();
    const found = id ? props.visiblePinnedComments().find((item) => item.comment.id === id) : undefined;
    return found ? { kind: "view" as const, frameId: found.comment.frameId, x: found.comment.x, y: found.comment.y, item: found } : null;
  };
  return (
    <If when={activeTarget()}>
      {(target) => {
        const frame = () => {
          const fid = target().frameId;
          const f = fid ? props.framesById().get(fid) : undefined;
          return f && f.page === props.activePageId() && !f.hidden ? f : null;
        };
        const coords = () => pinScreenCoords(props.camera, frame(), target().x, target().y);
        const item = () => (target().kind === "view" ? target().item : null);
        return (
          <View class="absolute z-80" style={{ left: coords().left, top: coords().top }}>
            <CommentCanvasPopover
              mode={target().kind} targetLabel={frame()?.title ?? "Canvas comment"}
              comment={item()?.comment ?? null} pinNumber={item()?.number ?? null}
              draft={target().kind === "create" ? props.commentDraft() : ""}
              onDraftChange={(v) => { if (target().kind === "create") props.commentDraft.set(v); }}
              onSubmit={() => { if (target().kind === "create") props.onSubmitComment(); }}
              onClose={() => { if (target().kind === "create") { setPendingCommentPin(null); setUiInputFocused(false); } else setActiveCommentId(null); }}
              onAskAgent={(c) => { setActiveCommentId(null); askAgentAboutComment(props.slug, c); }}
              onFixWithAgent={(c) => { setActiveCommentId(null); fixCommentsWithAgent(props.slug, [c]); }}
              fixing={Boolean(item() && isCommentBeingFixed(props.slug, item()?.comment.id ?? ""))}
              agentBusy={props.agentBusy()}
              onToggleResolve={(cid) => toggleCommentResolved(props.slug, cid)}
              onDelete={(cid) => { deleteComment(props.slug, cid); setActiveCommentId(null); }}
              onEdit={(cid, body) => editComment(props.slug, cid, body)}
              onAddReply={(cid, body) => addCommentReply(props.slug, cid, body)}
              onEditReply={(cid, rid, body) => editCommentReply(props.slug, cid, rid, body)}
              onDeleteReply={(cid, rid) => deleteCommentReply(props.slug, cid, rid)}
            />
          </View>
        );
      }}
    </If>
  );
}
