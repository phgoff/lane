import { cleanup, effect, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { setUiInputFocused } from "../store";
import type { DesignComment } from "../types";
import { UiButton, UiIconButton } from "../ui";
import { glassStyle } from "../ui/glass";

const POPOVER_MARGIN = 12;
const DEFAULT_W = 264;
const DEFAULT_H = 190;
const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const INPUT_BASE = `w-full border border-hairline bg-field text-foreground focus:border-ring ${CTRL}`;

type EditState = { kind: "none" } | { kind: "comment"; draft: string } | { kind: "reply"; replyId: string; draft: string };

function InlineEditActions(props: {
  testID: string; accessibilityLabel: string; saveLabel: string; inputClass: string;
  value: string; onChange: (v: string) => void; onCancel: () => void; onSave: () => void;
}) {
  return (
    <View class="gap-1.5">
      <Input
        testID={props.testID} accessibilityLabel={props.accessibilityLabel} value={props.value}
        onFocus={() => setUiInputFocused(true)} onBlur={() => setUiInputFocused(false)}
        onChange={({ value }) => props.onChange(value)} onSubmit={props.onSave} class={props.inputClass}
      />
      <View class="flex-row items-center justify-end gap-1">
        <UiButton label="Cancel" size="sm" variant="ghost" onPress={props.onCancel} />
        <UiButton label="Save" accessibilityLabel={props.saveLabel} size="sm" variant="primary" disabled={!props.value.trim()} onPress={props.onSave} />
      </View>
    </View>
  );
}

function CommentViewFooter(props: {
  comment?: DesignComment | null; fixing?: boolean; agentBusy?: boolean;
  onToggleResolve?: (id: string) => void; onFixWithAgent?: (c: DesignComment) => void; onAskAgent?: (c: DesignComment) => void;
}) {
  return (
    <View class="flex-row items-center justify-between gap-1.5 pt-1 border-t border-hairline">
      <Button
        accessibilityLabel={props.comment?.resolved ? "Reopen comment" : "Resolve comment"}
        onPress={() => { if (props.comment) props.onToggleResolve?.(props.comment.id); }}
        class="h-6 px-2 rounded-md bg-field hover:bg-muted items-center justify-center"
      >
        <Text class={`text-foreground ${CTRL}`}>{props.comment?.resolved ? "Reopen" : "Resolve"}</Text>
      </Button>
      <View class="flex-row items-center gap-1">
        <If when={!props.comment?.resolved && Boolean(props.onFixWithAgent)}>
          <UiButton
            testID="fix-comment-with-agent" label={props.fixing ? "Fixing…" : "Fix"} icon="Sparkles" size="sm" variant="primary"
            disabled={Boolean(props.fixing || props.agentBusy)}
            onPress={() => { if (props.comment) props.onFixWithAgent?.(props.comment); }}
          />
        </If>
        <UiButton testID="ask-agent-about-comment" label="Ask" icon="MessageSquare" size="sm" variant="ghost" onPress={() => { if (props.comment) props.onAskAgent?.(props.comment); }} />
      </View>
    </View>
  );
}

export function CommentCanvasPopover(props: {
  mode: "create" | "view"; targetLabel: string; comment?: DesignComment | null; pinNumber?: number | null;
  draft: string; left?: number; top?: number; viewportWidth?: number; viewportHeight?: number;
  onDraftChange: (v: string) => void; onSubmit: () => void; onClose: () => void;
  onAskAgent?: (c: DesignComment) => void; onFixWithAgent?: (c: DesignComment) => void;
  fixing?: boolean; agentBusy?: boolean; onToggleResolve?: (id: string) => void;
  onDelete?: (id: string) => void; onEdit?: (id: string, body: string) => void;
  onAddReply?: (id: string, body: string) => void; onEditReply?: (cid: string, rid: string, body: string) => void;
  onDeleteReply?: (cid: string, rid: string) => void;
}) {
  const edit = signal<EditState>({ kind: "none" });
  const replyDraft = signal("");
  const hovered = signal<string | null>(null);
  const size = signal({ width: DEFAULT_W, height: DEFAULT_H });

  effect(() => { void props.comment?.id; void props.mode; edit.set({ kind: "none" }); });
  cleanup(() => { setUiInputFocused(false); });

  const stopEdit = () => { edit.set({ kind: "none" }); setUiInputFocused(false); };
  const saveEdit = () => {
    const e = edit(), c = props.comment;
    if (c && e.kind === "comment" && e.draft.trim()) props.onEdit?.(c.id, e.draft.trim());
    else if (c && e.kind === "reply" && e.draft.trim()) props.onEditReply?.(c.id, e.replyId, e.draft.trim());
    stopEdit();
  };
  const submitReply = () => {
    const next = replyDraft().trim();
    if (!props.comment || !next) return;
    props.onAddReply?.(props.comment.id, next);
    replyDraft.set(""); setUiInputFocused(false);
  };

  const replies = () => props.comment?.replies ?? [];
  const vpW = () => Math.max(DEFAULT_W + POPOVER_MARGIN * 2, props.viewportWidth ?? 900);
  const vpH = () => Math.max(DEFAULT_H + POPOVER_MARGIN * 2, props.viewportHeight ?? 760);
  const hasCoords = () => props.left !== undefined || props.top !== undefined;
  const clampCoord = (raw: number | undefined, vp: number, dim: number) =>
    Math.max(POPOVER_MARGIN, Math.min(Math.max(POPOVER_MARGIN, vp - dim - POPOVER_MARGIN), Math.round(raw ?? POPOVER_MARGIN)));
  const isEditingComment = () => edit().kind === "comment";
  const commentEditDraft = () => {
    const current = edit();
    return current.kind === "comment" ? current.draft : "";
  };
  const replyEditDraft = () => {
    const current = edit();
    return current.kind === "reply" ? current.draft : "";
  };

  return (
    <View
      testID="canvas-comment-popover"
      onLayout={(e) => { const w = Math.round(e.bounds.size.width), h = Math.round(e.bounds.size.height); if (w > 0 && h > 0) size.set({ width: w, height: h }); }}
      class="w-64 border p-3 gap-2 cursor-default rounded-xl corner-squircle shadow-md"
      style={{
        ...glassStyle(), position: hasCoords() ? "absolute" : undefined,
        left: hasCoords() ? clampCoord(props.left, vpW(), size().width) : undefined,
        top: hasCoords() ? clampCoord(props.top, vpH(), size().height) : undefined,
        maxWidth: Math.max(200, vpW() - POPOVER_MARGIN * 2), zIndex: hasCoords() ? 80 : undefined,
      }}
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
          <If when={props.mode === "view" && typeof props.pinNumber === "number"}>
            <View class="px-1.5 py-0.5 bg-accent rounded-full">
              <Text class="text-accent-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">{`#${props.pinNumber}`}</Text>
            </View>
          </If>
          <Text class={`flex-1 text-foreground ${CTRL} line-clamp-1`}>{props.mode === "create" ? "New comment" : (props.comment?.author ?? "Comment")}</Text>
        </View>
        <UiIconButton icon="X" size={12} accessibilityLabel="Close comment card" class="size-5" onPress={() => { stopEdit(); props.onClose(); }} />
      </View>
      <Text class={`text-muted-foreground ${CTRL} line-clamp-1`}>{props.targetLabel}</Text>

      <If
        when={props.mode === "create"}
        else={
          <View class="gap-2">
            <If
              when={isEditingComment()}
              else={
                <View onMouseEnter={() => hovered.set("comment")} onMouseLeave={() => { if (hovered() === "comment") hovered.set(null); }} class="flex-row items-start justify-between gap-2 px-1.5 py-1 hover:bg-field rounded-md corner-squircle">
                  <Text class={`flex-1 text-foreground ${CTRL}`}>{props.comment?.body ?? ""}</Text>
                  <If when={Boolean(props.comment)}>
                    <View class="flex-row items-center gap-1 shrink-0 pt-0.5" style={{ opacity: hovered() === "comment" ? 1 : 0 }}>
                      <UiIconButton icon="Pencil" size={11} accessibilityLabel="Edit comment" tooltip="Edit comment" onPress={() => { if (props.comment) { edit.set({ kind: "comment", draft: props.comment.body }); setUiInputFocused(true); } }} class="size-4 hover:bg-transparent" />
                      <UiIconButton icon="Trash2" size={11} accessibilityLabel="Delete comment" tooltip="Delete comment" onPress={() => { if (props.comment) props.onDelete?.(props.comment.id); }} class="size-4 hover:bg-transparent" />
                    </View>
                  </If>
                </View>
              }
            >
              <InlineEditActions
                testID="canvas-comment-edit-input" accessibilityLabel="Edit comment text" saveLabel="Save comment"
                inputClass={`h-8 px-2.5 rounded-lg corner-squircle ${INPUT_BASE}`}
                value={commentEditDraft()}
                onChange={(v) => edit.set({ kind: "comment", draft: v })} onCancel={stopEdit} onSave={saveEdit}
              />
            </If>

            <If when={!isEditingComment() && replies().length > 0}>
              <View class="gap-1.5 border-t border-hairline pt-2">
                <Each of={replies()} key={(r) => r.id}>
                  {(reply) => {
                    const editingThis = () => { const e = edit(); return e.kind === "reply" && e.replyId === reply().id; };
                    return (
                      <View onMouseEnter={() => hovered.set(reply().id)} onMouseLeave={() => { if (hovered() === reply().id) hovered.set(null); }} class="bg-field px-2 py-1.5 gap-1 rounded-md corner-squircle">
                        <Text class={`flex-1 text-foreground ${CTRL} line-clamp-1`}>{reply().author}</Text>
                        <If
                          when={editingThis()}
                          else={
                            <View class="flex-row items-start justify-between gap-2">
                              <Text class={`flex-1 text-foreground ${CTRL}`}>{reply().body}</Text>
                              <View class="flex-row items-center gap-1 shrink-0 pt-0.5" style={{ opacity: hovered() === reply().id ? 1 : 0 }}>
                                <UiIconButton icon="Pencil" size={10.5} accessibilityLabel="Edit reply" onPress={() => { edit.set({ kind: "reply", replyId: reply().id, draft: reply().body }); setUiInputFocused(true); }} class="size-4 hover:bg-transparent" />
                                <UiIconButton icon="Trash2" size={10.5} accessibilityLabel="Delete reply" onPress={() => { if (props.comment) props.onDeleteReply?.(props.comment.id, reply().id); }} class="size-4 hover:bg-transparent" />
                              </View>
                            </View>
                          }
                        >
                          <InlineEditActions
                            testID="canvas-reply-edit-input" accessibilityLabel="Edit reply text" saveLabel="Save reply"
                            inputClass={`h-7 px-2 bg-card rounded-md ${INPUT_BASE}`}
                            value={replyEditDraft()}
                            onChange={(v) => edit.set({ kind: "reply", replyId: reply().id, draft: v })} onCancel={stopEdit} onSave={saveEdit}
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>

            <If when={Boolean(props.comment) && !isEditingComment()}>
              <View class="flex-row items-center gap-1.5 border-t border-hairline pt-2">
                <Input
                  testID="canvas-comment-reply-input" accessibilityLabel="Reply to comment" value={replyDraft()} placeholder="Reply…"
                  onFocus={() => setUiInputFocused(true)} onBlur={() => setUiInputFocused(false)}
                  onChange={({ value }) => replyDraft.set(value)} onSubmit={submitReply}
                  class={`h-7 flex-1 min-w-0 px-2 rounded-lg corner-squircle ${INPUT_BASE}`}
                />
                <UiButton label="Reply" accessibilityLabel="Post reply" size="sm" variant="secondary" disabled={!replyDraft().trim()} onPress={submitReply} />
              </View>
              <CommentViewFooter comment={props.comment} fixing={props.fixing} agentBusy={props.agentBusy} onToggleResolve={props.onToggleResolve} onFixWithAgent={props.onFixWithAgent} onAskAgent={props.onAskAgent} />
            </If>
          </View>
        }
      >
        <View class="gap-2">
          <Input
            testID="canvas-comment-input" accessibilityLabel="Comment text" value={props.draft} placeholder="Add a comment…"
            onFocus={() => setUiInputFocused(true)} onBlur={() => setUiInputFocused(false)}
            onChange={({ value }) => props.onDraftChange(value)} onSubmit={props.onSubmit}
            class={`h-8 px-2.5 rounded-lg corner-squircle ${INPUT_BASE}`}
          />
          <View class="flex-row items-center justify-end gap-1.5">
            <UiButton label="Cancel" size="sm" variant="ghost" onPress={props.onClose} />
            <UiButton label="Post" size="sm" variant="primary" disabled={!props.draft.trim()} onPress={props.onSubmit} />
          </View>
        </View>
      </If>
    </View>
  );
}
