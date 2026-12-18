import {
  Animated, AnimatedValue, Canvas, cleanup, Clipboard, colorScheme, computed, effect, type CompositeAnimation,
  type InputRef, keymap, List, type ListRef, reduceMotion, Scroll, signal, Text, token, untracked, View,
  type ViewProps, type ViewRef,
} from "nsh";
import {
  Button, Input, Switch, TextView, type MarkdownExtension, type MarkdownOptions, type TextViewClasses,
  type TextViewCodeAction, type TextViewMenuItem,
} from "nsh/base";
import { currentWindow } from "nsh/desktop";
import type { PermissionDecision } from "../bridge/acp";
import { nativeCommandKeyHeld, nativePickOpenFiles, nativeStyleComposerNode, nativeStyleComposerTokens } from "../bridge/core";
import {
  activeAcpHarness, activeAcpTurnStatus, activeAgentModel, activeChatSession, activeChatSessionId, activeFrameId,
  activePageId, activeReasoningEffort, activeSquadPlayers, agentHarnessLabel, attachFrameReference, buildContinuePrompt, cancelActiveTurn, canSteerActiveChat, canUndo,
  canvasSelectionRevision, cardThumbnailUrl, chatForProject, clearActiveChatTextSelection, clearDismissedChatContext, compactChatSession,
  compactionBlockedReason, configuredSquadSlots, consumeComposerInsert, continueInNewChatSession, createNewChatSession,
  currentFollowUpMode, currentPickedElement, customHarnessBadge, dismissChatContextTarget, dismissChatContextTargets,
  effortsForHarness, filterRedundantSystemErrors, filterSkills, formatCompactTokens, formatTurnCost, harnessIconId, isAgentBusy, isAutoCompactEnabled,
  isChatContextDismissed, isSessionCompacting, isSquadModeEnabled, loadSkillsForProject, openReferencePreview,
  parseComposerSkillTrigger, pendingChatHandoff, pendingComposerInsert, pendingPermissionsForProject,
  pendingQuestionForProject, pickedElements, prepareChatSubmissionWithSkills, prependSelectionContexts,
  prewarmHarnessCatalogs, projectBySlug, queuedChatMessages, referencesForProject,
  removeQueuedChatMessage, replaceComposerSkillTrigger, resolveSelectionContext, respondAcpPermission, respondAcpQuestion, runningTurnDurationMs,
  selectedFrameIds, sessionContextSnapshot, setActiveChatTextSelection, setAutoCompactEnabled, shouldOfferContinueForMessage, showToast, skillsForProject,
  streamingAssistantText, submitAcpChatMessage, toggleFrameInSelection, toggleTurnUndo, topRedoTurnId, topUndoTurnId,
  type ContextMeterLevel, type SelectionContextChip, type SessionContextSnapshot,
} from "../store";
import type { AgentActivityStep, ChatMessage, McpSearchCard, SkillSummary } from "../types";
import {
  formatShortcut, type IconTone, isDesktopOs, isLinuxOs, isMacOs, isPrimaryModifier, isWindowsOs,
  type ModifierFlagsLike, toolTooltip, UiButton, UiCard, UiDivider, UiIcon, UiIconButton, UiPopover,
  SQUIRCLE,
} from "../ui";
import { assertNever, formatSelectorLabel } from "../ui/activity-classifier";
import { glassStyle } from "../ui/glass";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";
import { ThinkingOrb } from "../ui/ThinkingOrb";
import { ActivityTimelineCard, AgentActivityDisclosure, CollapsibleTraceCard, LiveTurnStatusStrip } from "./AgentActivityDisclosure";
import { AgentQuestionCard } from "./AgentQuestionCard";
import {
  mergeAttachedFiles, parseDroppedFileUri, prepareChatSubmissionWithAttachments,
  type ChatAttachedFile,
} from "./chat-attachments";
import { ChatHistoryPanel } from "./ChatHistoryPanel";
import { ChatMentionPicker, filterMentionItems, parseComposerMentionTrigger, replaceComposerMentionTrigger, type ChatMentionItem, type ComposerMentionTrigger } from "./ChatMentionPicker";
import { HarnessBadgeIcon } from "./ChatModelPicker";
import { ChatSkillPicker } from "./ChatSkillPicker";
import {
  ChatCompactionDivider, ChatHandoffDivider, ChatTurnInterruptedDivider, parseInterruptedSystemNotice, TurnChangesBar,
} from "./ChatTurnMeta";
import { McpReferenceCardGrid } from "./McpReferenceCards";
import { formatCompactEffortLabel, formatCompactModelName } from "./model-label";

export { ActivityTimelineCard };

const CHAT_BOTTOM_THRESHOLD = 40;
const CHAT_ESTIMATED_ITEM_SIZE = 320;
const CHAT_SCROLL_ANCHOR = { autoscrollToBottomThreshold: CHAT_BOTTOM_THRESHOLD };
const EMPTY_ACTIVITY: AgentActivityStep[] = [];
const chatCaption = "text-(--type-caption-size)/(--type-caption-leading)";
const chatBody = "text-(--type-body-size)/(--type-body-leading)";
const chatControl = "text-(--type-control-size)/(--type-control-leading)";
const CHAT_TEXT_CONTEXT_MENU: TextViewMenuItem[] = [
  { id: "copy" },
  { id: "openLink" },
  { id: "copyLink" },
];
const CHAT_CODE_BLOCK_ACTIONS: TextViewCodeAction[] = [{ id: "copy", label: "Copy code" }];
const COPY_FEEDBACK_MS = 1600;
const TURN_STATUS_LABELS: Record<string, string> = { waitingAnswer: "Waiting for answer", waitingPermission: "Waiting", queued: "Queued" };

type SkillTrigger = NonNullable<ReturnType<typeof parseComposerSkillTrigger>>;
type ActiveAutocomplete =
  | { kind: "skill"; query: string; trigger: SkillTrigger; totalCount: number; items: SkillSummary[] }
  | { kind: "mention"; query: string; trigger: ComposerMentionTrigger; totalCount: number; items: ChatMentionItem[] };
interface UserMessagePill { kind: "element" | "frame"; label: string; raw: string; }

const USER_MESSAGE_SKILL_EXTENSIONS: MarkdownExtension[] = [
  { name: "skill", pattern: "(?:\\$|/skill:)[A-Za-z][A-Za-z0-9._-]*" },
];
const USER_MESSAGE_MARKDOWN_OPTIONS: MarkdownOptions = { math: false };

function chatMessageClasses() {
  const emphasis = `font-[${token("weight-emphasis")}]`;
  const regular = `font-[${token("weight-regular")}]`;
  const user: TextViewClasses = {
    root: `${chatControl} ${regular} text-foreground`,
    paragraph: `${chatControl} my-0`,
    strong: emphasis,
    code: `${chatCaption} font-mono bg-muted`,
    codeBlock: "bg-card border border-hairline",
    codeBlockCode: chatCaption,
    custom: `${chatControl} ${emphasis} text-accent`,
  };
  const assistant: TextViewClasses = {
    root: `flex-1 gap-1.5 ${chatControl} ${regular} text-foreground`, paragraph: `${chatControl} my-0`,
    heading: `${chatControl} ${emphasis} mt-1.5 mb-0 text-foreground`, heading1: `${chatBody} ${emphasis}`, heading2: `${chatBody} ${emphasis}`,
    heading3: `${chatControl} ${emphasis}`, heading4: `${chatControl} ${emphasis}`, heading5: `${chatControl} ${emphasis}`, heading6: `${chatControl} ${emphasis}`,
    strong: emphasis, list: "gap-1 my-0", listItem: "my-0", listItemContent: `gap-0.5 ${chatControl}`, listMarker: `${chatControl} text-muted-foreground`,
    blockquote: `${chatControl} text-muted-foreground`, code: `${chatCaption} font-mono bg-field`, codeBlock: "bg-field border border-hairline",
    codeBlockCode: chatCaption, tableCell: chatCaption, tableHeaderCell: `${chatCaption} ${emphasis}`,
  };
  const system: TextViewClasses = { root: `flex-1 ${chatControl} ${regular} text-muted-foreground`, paragraph: `${chatControl} my-0`, strong: `${emphasis} text-foreground`, code: `${chatCaption} font-mono bg-muted`, codeBlock: "bg-card border border-hairline", codeBlockCode: chatCaption };
  return { user, assistant, system };
}

export function parseUserMessagePills(content: string, slug: string): { pills: UserMessagePill[]; text: string } {
  const pills: UserMessagePill[] = [];
  const leadingSkills: string[] = [];
  let rest = content;
  while (rest.length > 0) {
    const skill = /^(?:\$|\/skill:)([A-Za-z][A-Za-z0-9._-]*)(?:\s+([\s\S]*))?$/.exec(rest);
    if (skill) { leadingSkills.push(`$${skill[1].trim()}`); rest = (skill[2] ?? "").trimStart(); continue; }
    const elem = /^@element:([^\s]+(?:\s*>\s*[^\s]+)*)(?:\s+([\s\S]*))?$/.exec(rest);
    if (elem) { const raw = elem[1].trim(); pills.push({ kind: "element", label: formatSelectorLabel(raw), raw }); rest = (elem[2] ?? "").trimStart(); continue; }
    const frame = /^@frame:([^\s]+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (frame) {
      const frameId = frame[1].trim();
      const title = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId)?.title;
      pills.push({ kind: "frame", label: title || frameId, raw: frameId });
      rest = (frame[2] ?? "").trimStart();
      continue;
    }
    break;
  }
  const prefix = leadingSkills.join(" ");
  const text = prefix && rest ? `${prefix} ${rest}` : (prefix || rest);
  return { pills, text };
}

function collectPageMentions(slug: string): ChatMentionItem[] {
  const project = projectBySlug(slug)?.project;
  const pageId = activePageId() || project?.pages[0]?.id || "page-1";
  const orderVisibleFirst = <T extends { hidden?: boolean | null }>(items: T[]) => [
    ...items.filter((i) => !i.hidden), ...items.filter((i) => Boolean(i.hidden)),
  ];
  const frames = orderVisibleFirst((project?.frames ?? []).filter((f) => f.page === pageId));
  const refs = orderVisibleFirst(referencesForProject(slug).filter((r) => r.page === pageId));
  return [
    ...frames.map((f): ChatMentionItem => ({ kind: "frame", id: f.id, title: f.title, meta: `${f.width}×${f.height}`, token: `@frame:${f.id}`, hidden: Boolean(f.hidden) })),
    ...refs.map((r): ChatMentionItem => ({ kind: "reference", id: r.id, title: r.title, meta: "Reference", token: `@ref:${r.id}`, hidden: Boolean(r.hidden) })),
  ];
}

function collectSelectionContexts(
  slug: string,
  titleById: ReadonlyMap<string, string>,
): SelectionContextChip[] {
  const activeId = activeFrameId();
  const keepVisible = (list: Array<SelectionContextChip | null>): SelectionContextChip[] =>
    list.filter((c): c is SelectionContextChip => Boolean(c && !isChatContextDismissed(c.targetKey)));

  const ids = selectedFrameIds();
  if (ids.length > 1) {
    return keepVisible(ids.map((fid) => resolveSelectionContext(fid, titleById.get(fid) ?? fid, null)));
  }
  const titleOf = (fid: string | null) => (fid ? (titleById.get(fid) ?? fid) : null);
  const picked = pickedElements();
  if (picked.length > 1 && activeId) return keepVisible(picked.map((el) => resolveSelectionContext(activeId, titleOf(activeId), el)));
  return keepVisible([resolveSelectionContext(activeId, titleOf(activeId), currentPickedElement())]);
}

function copyText(text: string): void {
  try { void Clipboard.writeText(text); } catch {}
}

function ChatCopyButton(props: {
  text: string;
  label: string;
  testID?: string;
  labelSide?: "left" | "right";
  onCopiedChange?: (copied: boolean) => void;
}) {
  const copied = signal(false);
  const copyOpacity = new AnimatedValue(1);
  const checkOpacity = new AnimatedValue(0);
  const checkScale = new AnimatedValue(0.7);
  const labelOpacity = new AnimatedValue(0);
  let activeAnim: CompositeAnimation | null = null;
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  const stopAnim = () => {
    activeAnim?.stop();
    activeAnim = null;
  };
  const clearTimer = () => {
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  };
  cleanup(() => {
    clearTimer();
    stopAnim();
  });

  const animateTo = (isCopied: boolean) => {
    stopAnim();
    if (reduceMotion()) {
      copyOpacity.set(isCopied ? 0 : 1);
      checkOpacity.set(isCopied ? 1 : 0);
      checkScale.set(isCopied ? 1 : 0.7);
      labelOpacity.set(isCopied ? 1 : 0);
      return;
    }
    const anim = Animated.parallel([
      Animated.timing(copyOpacity, { toValue: isCopied ? 0 : 1, duration: 120 }),
      Animated.timing(checkOpacity, { toValue: isCopied ? 1 : 0, duration: 120 }),
      isCopied
        ? Animated.spring(checkScale, { toValue: 1, stiffness: 420, damping: 24, mass: 0.8 })
        : Animated.timing(checkScale, { toValue: 0.7, duration: 120 }),
      Animated.timing(labelOpacity, { toValue: isCopied ? 1 : 0, duration: 120 }),
    ]);
    activeAnim = anim;
    void anim.start(() => {
      if (activeAnim === anim) activeAnim = null;
    });
  };

  const handlePress = () => {
    copyText(props.text);
    clearTimer();
    copied.set(true);
    props.onCopiedChange?.(true);
    animateTo(true);
    resetTimer = setTimeout(() => {
      resetTimer = null;
      copied.set(false);
      props.onCopiedChange?.(false);
      animateTo(false);
    }, COPY_FEEDBACK_MS);
  };

  const labelEl = () => (
    <If when={copied()}>
      <View style={{ opacity: labelOpacity, pointerEvents: "none" }}>
        <Text class={`text-live ${chatCaption} font-[${token("weight-emphasis")}]`}>Copied</Text>
      </View>
    </If>
  );

  return (
    <View class="flex-row items-center gap-1">
      <If when={props.labelSide === "left"}>{labelEl()}</If>
      <Button
        testID={props.testID}
        accessibilityLabel={props.label}
        tooltip={toolTooltip(copied() ? "Copied" : props.label)}
        onPress={handlePress}
        class={`size-5 shrink-0 items-center justify-center rounded-md ${SQUIRCLE} hover:bg-field active:scale-[0.94] transition-transform duration-75`}
      >
        <View class="relative size-3.5 items-center justify-center">
          <View class="absolute inset-0 items-center justify-center" style={{ opacity: copyOpacity }}>
            <UiIcon name="Copy" size={11.5} tone="icon-muted" />
          </View>
          <View
            class="absolute inset-0 items-center justify-center"
            style={{ opacity: checkOpacity, transform: [{ scale: checkScale }] }}
          >
            <UiIcon name="Check" size={11.5} tone="live" />
          </View>
        </View>
      </Button>
      <If when={props.labelSide !== "left"}>{labelEl()}</If>
    </View>
  );
}

function sendButtonTone(canSend: boolean, queue: boolean): IconTone {
  if (!canSend) return "icon-muted";
  return queue ? "accent-foreground" : "primary-foreground";
}

function ChatDrawerHeader(props: { slug: string; historyOpen: boolean; onToggleHistory: () => void; onBack: () => void; onNewChat: () => void }) {
  const compacting = () => isSessionCompacting(props.slug);
  const statusLabel = () => {
    if (compacting()) return "Compacting context…";
    return TURN_STATUS_LABELS[activeAcpTurnStatus(props.slug)] ?? null;
  };
  return (
    <View class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-hairline px-3">
      <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
        <If
          when={props.historyOpen}
          else={
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <Text class={`text-foreground ${chatBody} line-clamp-1 font-[${token("weight-emphasis")}]`}>Chat</Text>
              <If when={statusLabel()}>{(label) => <Text class={`text-muted-foreground ${chatCaption} line-clamp-1`}>{label()}</Text>}</If>
            </View>
          }
        >
          <View class="flex-row items-center gap-1 flex-1 min-w-0">
            <UiIconButton icon="ChevronLeft" size={13} accessibilityLabel="Back to chat" tooltip="Back" onPress={props.onBack} />
            <Text class={`text-foreground ${chatBody} line-clamp-1 font-[${token("weight-emphasis")}]`}>History</Text>
          </View>
        </If>
      </View>
      <View class="flex-row items-center gap-0.5">
        <UiIconButton icon="History" size={13} active={props.historyOpen} accessibilityLabel="Chat history" tooltip="Chat history" onPress={props.onToggleHistory} />
        <UiIconButton icon="Plus" size={13} accessibilityLabel="New chat" tooltip="New chat" onPress={props.onNewChat} />
      </View>
    </View>
  );
}

function ChatPermissionsBanner(props: { slug: string }) {
  const answer = (permId: string, decision: PermissionDecision) => respondAcpPermission(props.slug, permId, decision);
  return (
    <If when={pendingPermissionsForProject(props.slug).length > 0}>
      <View class="gap-1.5 px-3 pt-3">
        <Each of={pendingPermissionsForProject(props.slug)} key={(p) => p.permissionId}>
          {(perm) => (
            <UiCard class="gap-2 border-accent" glass>
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="AlertTriangle" size={13} tone="destructive" />
                <Text class={`flex-1 text-foreground ${chatControl} line-clamp-1`}>Permission required</Text>
              </View>
              <Text class={`text-muted-foreground ${chatControl}`}>{perm().message}</Text>
              <View class="flex-row items-center gap-1.5">
                <UiButton label="Allow once" size="sm" variant="primary" onPress={() => answer(perm().permissionId, "allowOnce")} />
                <UiButton label="Always" size="sm" variant="secondary" onPress={() => answer(perm().permissionId, "allowAlways")} />
                <UiButton label="Deny" size="sm" variant="destructive" onPress={() => answer(perm().permissionId, "deny")} />
              </View>
            </UiCard>
          )}
        </Each>
      </View>
    </If>
  );
}

function ChatPendingQueue(props: { slug: string }) {
  const pending = computed(() => queuedChatMessages(props.slug));
  return (
    <If when={pending().length > 0}>
      <View testID="chat-pending-queue" class={`w-full min-w-0 rounded-lg ${SQUIRCLE} border border-hairline bg-field px-2.5 py-1.5 gap-1`}>
        <If when={pending().length > 1}>
          <Text class={`text-muted-foreground ${chatCaption} font-[${token("weight-emphasis")}] tabular-nums`}>{`Queued · ${pending().length}`}</Text>
        </If>
        <Scroll scrollbar={false} class="max-h-24">
          <View class="gap-1">
            <Each of={pending()} key={(message) => message.id}>
              {(message, index) => (
                <View class="min-h-6 min-w-0 flex-row items-center gap-2" classList={{ "border-t border-hairline/60 pt-1": index() > 0 }}>
                  <If when={pending().length === 1}>
                    <Text class={`shrink-0 text-muted-foreground ${chatCaption} font-[${token("weight-emphasis")}]`}>Queued</Text>
                  </If>
                  <Text class={`flex-1 min-w-0 text-foreground ${chatControl} line-clamp-1`}>{message().text}</Text>
                  <UiIconButton icon="X" size={11} class="size-5 shrink-0 hover:bg-muted rounded-md" accessibilityLabel={`Remove queued message: ${message().text}`} onPress={() => removeQueuedChatMessage(props.slug, message().id)} />
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </View>
    </If>
  );
}

function ChatSquadRoster(props: { slug: string }) {
  const players = () => activeSquadPlayers(props.slug);
  const hasDuplicateLabel = (label: string, slotIndex: number) =>
    players().some((other) => other.label === label && other.slotIndex !== slotIndex);
  return (
    <If when={players().length > 0}>
      <View testID="chat-squad-roster" class={`border border-hairline bg-card/90 px-2.5 py-2 gap-1.5 rounded-xl ${SQUIRCLE}`}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class={`text-muted-foreground ${chatCaption} font-[${token("weight-emphasis")}]`}>Parallel Squad</Text>
          <Text class={`text-muted-foreground ${chatCaption} tabular-nums`}>{`${players().filter((p) => p.status === "done").length}/${players().length} done`}</Text>
        </View>
        <Each of={players()} key={(p) => p.id}>
          {(player) => (
            <View class="flex-row items-center gap-2 min-w-0">
              <View class="size-2 shrink-0 rounded-full" style={{ backgroundColor: player().color }} />
              <View class="shrink-0">
                <HarnessBadgeIcon
                  harness={harnessIconId(player().harness)}
                  badge={customHarnessBadge(player().harness)}
                  compact
                  badgeTestID={`squad-player-badge-${player().slotIndex}`}
                />
              </View>
              <View class="shrink-0 flex-row items-center gap-1">
                <Text class={`shrink-0 text-foreground ${chatCaption} font-[${token("weight-emphasis")}]`}>{player().label}</Text>
                <If when={hasDuplicateLabel(player().label, player().slotIndex)}>
                  <Text class={`shrink-0 text-muted-foreground/75 ${chatCaption}`}>{`P${player().slotIndex + 1}`}</Text>
                </If>
              </View>
              <Text class={`flex-1 min-w-0 text-muted-foreground ${chatCaption} line-clamp-1`}>{player().frameTitle}</Text>
              <Text class={`shrink-0 ${chatCaption}`} classList={{ "text-live": player().status === "done", "text-destructive": player().status === "error", "text-muted-foreground": player().status === "running" || player().status === "cancelled" }}>
                {player().status === "done" ? "Done" : player().action}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

function dismissSingleContext(c: SelectionContextChip): void {
  if (c.kind === "frame" && c.frameId && selectedFrameIds().length > 1) toggleFrameInSelection(c.frameId);
  else dismissChatContextTarget(c.targetKey);
}

function summarizeContextGroup(contexts: readonly SelectionContextChip[]): { kind: "element" | "frame"; countLabel: string; pillLabel: string } {
  // Fast O(1) short-circuit for large homogeneous frame selections during marquee drag.
  const allElements = contexts.length > 0 && contexts[0].kind === "element" && contexts.every((c) => c.kind === "element");
  const kind = allElements ? "element" : "frame";
  const countLabel = `${contexts.length} ${allElements ? "elements" : "frames"}`;
  const frameTitle = allElements ? contexts[0]?.frameTitle : undefined;
  const sameFrame = Boolean(frameTitle && contexts.every((c) => c.frameTitle === frameTitle));
  return { kind, countLabel, pillLabel: sameFrame ? `${countLabel} · ${frameTitle}` : countLabel };
}

function ChatContextStrip(props: {
  contexts: SelectionContextChip[];
  files: ChatAttachedFile[];
  onRemoveFile: (path: string) => void;
}) {
  const groupOpen = signal(false);
  const grouped = () => props.contexts.length > 2;
  const summary = computed(() => summarizeContextGroup(props.contexts));
  effect(() => { if (!grouped() && untracked(groupOpen)) groupOpen.set(false); });

  const clearAllContexts = () => {
    groupOpen.set(false);
    dismissChatContextTargets(props.contexts.map((c) => c.targetKey));
  };

  return (
    <If when={props.contexts.length > 0 || props.files.length > 0}>
      <View testID="chat-context-strip" class="min-w-0 flex-row flex-wrap items-center gap-1.5 px-1">
        <If
          when={grouped()}
          else={
            <Each of={props.contexts} key={(c) => c.targetKey}>
              {(ctx) => (
                <View class={`min-w-0 shrink max-w-full flex-row items-center gap-1.5 bg-field pl-2 pr-1 py-0.5 rounded-md ${SQUIRCLE}`}>
                  <UiIcon name={ctx().kind === "element" ? "Sliders" : "Layers"} size={11} tone="muted-foreground" />
                  <Text testID="chat-context-label" class={`min-w-0 shrink text-muted-foreground ${chatCaption} line-clamp-1`}>{ctx().label}</Text>
                  <Button
                    accessibilityLabel="Remove context chip"
                    onPress={() => dismissSingleContext(ctx())}
                    class={`size-4 shrink-0 items-center justify-center hover:bg-muted rounded-sm ${SQUIRCLE}`}
                  >
                    <UiIcon name="X" size={10} tone="muted-foreground" />
                  </Button>
                </View>
              )}
            </Each>
          }
        >
          <View class={`min-w-0 shrink max-w-full flex-row items-center gap-0.5 bg-field pl-2 pr-1 py-0.5 rounded-md ${SQUIRCLE}`}>
            <UiPopover
              open={groupOpen()} onOpenChange={(e) => groupOpen.set(e.open)}
              placement="top" align="start" offset={6} closeOnEscape closeOnPressOutside
              popupClass={`w-72 border border-border p-1.5 rounded-[10px] ${SQUIRCLE} shadow-md`}
              trigger={
                <Button
                  testID="chat-context-group-trigger"
                  accessibilityLabel={`Inspect ${summary().pillLabel}`}
                  class="min-w-0 shrink flex-row items-center gap-1.5 pr-1 hover:opacity-80"
                >
                  <UiIcon name={summary().kind === "element" ? "Sliders" : "Layers"} size={11} tone="muted-foreground" />
                  <Text testID="chat-context-label" class={`min-w-0 shrink text-muted-foreground ${chatCaption} tabular-nums line-clamp-1`}>
                    {summary().pillLabel}
                  </Text>
                  <UiIcon name="ChevronDown" size={10} tone="icon-muted" />
                </Button>
              }
            >
              <If when={groupOpen()}>
                <View testID="chat-context-group-popover" class="gap-1">
                  <View class="flex-row items-center justify-between gap-2 px-1.5 py-0.5 border-b border-hairline">
                    <Text class={`text-muted-foreground ${chatCaption} font-[${token("weight-emphasis")}] tabular-nums`}>{summary().pillLabel}</Text>
                    <Button testID="chat-context-clear-all" accessibilityLabel="Clear all selected context" onPress={clearAllContexts} class="px-1.5 py-0.5 rounded hover:bg-muted">
                      <Text class={`text-muted-foreground ${chatCaption}`}>Clear all</Text>
                    </Button>
                  </View>
                  <If
                    when={props.contexts.length > 24}
                    else={
                      <Scroll scrollbar={SUBTLE_SCROLLBAR_THEME} class="max-h-56">
                        <View class="gap-0.5">
                          <Each of={props.contexts} key={(c) => c.targetKey}>
                            {(ctx) => (
                              <View class="min-h-6 flex-row items-center gap-1.5 px-1.5 py-0.5 rounded-md hover:bg-field">
                                <UiIcon name={ctx().kind === "element" ? "Sliders" : "Layers"} size={11} tone="icon-muted" />
                                <Text class={`flex-1 min-w-0 text-foreground ${chatCaption} line-clamp-1`}>{ctx().shortLabel}</Text>
                                <Button
                                  accessibilityLabel={`Remove ${ctx().shortLabel}`}
                                  onPress={() => dismissSingleContext(ctx())}
                                  class={`size-4 shrink-0 items-center justify-center hover:bg-muted rounded-sm ${SQUIRCLE}`}
                                >
                                  <UiIcon name="X" size={10} tone="muted-foreground" />
                                </Button>
                              </View>
                            )}
                          </Each>
                        </View>
                      </Scroll>
                    }
                  >
                    <List
                      each={props.contexts}
                      keyExtractor={(c) => c.targetKey}
                      estimatedItemSize={26}
                      scrollbar={SUBTLE_SCROLLBAR_THEME}
                      class="h-56"
                      contentClass="gap-0.5"
                    >
                      {(ctx) => (
                        <View class="h-6 flex-row items-center gap-1.5 px-1.5 py-0.5 rounded-md hover:bg-field">
                          <UiIcon name={ctx().kind === "element" ? "Sliders" : "Layers"} size={11} tone="icon-muted" />
                          <Text class={`flex-1 min-w-0 text-foreground ${chatCaption} line-clamp-1`}>{ctx().shortLabel}</Text>
                          <Button
                            accessibilityLabel={`Remove ${ctx().shortLabel}`}
                            onPress={() => dismissSingleContext(ctx())}
                            class={`size-4 shrink-0 items-center justify-center hover:bg-muted rounded-sm ${SQUIRCLE}`}
                          >
                            <UiIcon name="X" size={10} tone="muted-foreground" />
                          </Button>
                        </View>
                      )}
                    </List>
                  </If>
                </View>
              </If>
            </UiPopover>
            <Button
              accessibilityLabel="Remove context chip"
              tooltip="Remove all"
              onPress={clearAllContexts}
              class={`size-4 shrink-0 items-center justify-center hover:bg-muted rounded-sm ${SQUIRCLE}`}
            >
              <UiIcon name="X" size={10} tone="muted-foreground" />
            </Button>
          </View>
        </If>
        <Each of={props.files} key={(file) => file.id}>
          {(file, idx) => (
            <View
              testID={`chat-file-chip-${idx()}`}
              tooltip={toolTooltip(file().path, "top")}
              class={`min-w-0 shrink max-w-full flex-row items-center gap-1.5 bg-field border border-hairline pl-2 pr-1 py-0.5 rounded-md ${SQUIRCLE}`}
            >
              <UiIcon name={file().kind === "image" ? "Image" : "FileText"} size={11} tone="muted-foreground" />
              <Text testID="chat-file-chip-label" class={`min-w-0 shrink text-foreground ${chatCaption} line-clamp-1`}>{file().name}</Text>
              <Button
                testID={`chat-file-chip-remove-${idx()}`}
                accessibilityLabel={`Remove file ${file().name}`}
                onPress={() => props.onRemoveFile(file().path)}
                class={`size-4 shrink-0 items-center justify-center hover:bg-muted rounded-sm ${SQUIRCLE}`}
              >
                <UiIcon name="X" size={10} tone="muted-foreground" />
              </Button>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

function ringStrokeToken(level: ContextMeterLevel): "icon" | "warning" | "destructive" {
  if (level === "critical") return "destructive";
  if (level === "warning") return "warning";
  return "icon";
}

function barFillClass(level: ContextMeterLevel): string {
  if (level === "critical") return "bg-destructive";
  if (level === "warning") return "bg-warning";
  return "bg-icon";
}

function contextFillPercent(snapshot: SessionContextSnapshot): number {
  if (snapshot.percentUsed !== undefined) {
    return Math.min(100, Math.max(0, snapshot.percentUsed));
  }
  if (snapshot.autoCompactThresholdTokens <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((snapshot.usedTokens / snapshot.autoCompactThresholdTokens) * 80)));
}

function contextHeaderRightText(snapshot: SessionContextSnapshot): string {
  if (snapshot.maxTokens !== undefined && snapshot.percentUsed !== undefined) {
    return `${snapshot.percentUsed}% · ${formatCompactTokens(snapshot.usedTokens)} / ${formatCompactTokens(snapshot.maxTokens)}`;
  }
  return formatCompactTokens(snapshot.usedTokens);
}

function contextThresholdCaption(snapshot: SessionContextSnapshot, autoEnabled: boolean, pending: boolean): string {
  if (!autoEnabled) return "Auto-compact off";
  if (pending) return "Will compact before your next message";
  if (snapshot.maxTokens !== undefined && snapshot.autoCompactThresholdPct !== undefined) {
    return `Auto-compacts at ${snapshot.autoCompactThresholdPct}% (${formatCompactTokens(snapshot.autoCompactThresholdTokens)})`;
  }
  return `Auto-compacts at ${formatCompactTokens(snapshot.autoCompactThresholdTokens)}`;
}

function buildContextTelemetryRows(snapshot: SessionContextSnapshot): Array<{ label: string; value: string }> {
  const { inputTokens, outputTokens, cacheHitPct, thoughtTokens, cost } = snapshot.totals;
  const rows: Array<{ label: string; value: string }> = [];
  if (inputTokens > 0 || outputTokens > 0) {
    rows.push({ label: "Input / Output", value: `${formatCompactTokens(inputTokens)} / ${formatCompactTokens(outputTokens)}` });
  }
  if (cacheHitPct !== undefined) {
    rows.push({ label: "Cache hit", value: `${cacheHitPct}%` });
  }
  if (thoughtTokens > 0) {
    rows.push({ label: "Reasoning", value: formatCompactTokens(thoughtTokens) });
  }
  if (cost && cost.amount > 0) {
    rows.push({ label: "Est. cost", value: formatTurnCost(cost) });
  }
  return rows;
}

function ContextRingIcon(props: { progress: number; level: ContextMeterLevel; size?: number }) {
  const sz = () => props.size ?? 14;
  return (
    <Canvas
      style={{ width: sz(), height: sz() }}
      draw={(cx, size) => {
        void colorScheme();
        const box = Math.min(size.width, size.height);
        const center = box / 2;
        const stroke = 2;
        const radius = Math.max(1, center - stroke / 2 - 0.5);
        const start = -Math.PI / 2;
        const clamped = Math.min(1, Math.max(0, props.progress));

        cx.lineWidth = stroke;
        cx.lineCap = "round";

        cx.beginPath();
        cx.arc(center, center, radius, 0, Math.PI * 2);
        cx.strokeStyle = token("floating-border");
        cx.stroke();

        if (clamped > 0) {
          cx.beginPath();
          cx.arc(center, center, radius, start, start + Math.PI * 2 * clamped);
          cx.strokeStyle = token(ringStrokeToken(props.level));
          cx.stroke();
        }
      }}
    />
  );
}

function ChatContextMeter(props: { slug: string; onBeforeOpen?: () => void }) {
  const open = signal(false);
  const snapshot = computed(() => sessionContextSnapshot(props.slug));
  const compacting = computed(() => isSessionCompacting(props.slug));
  const visible = computed(() => snapshot().usedTokens > 0 || compacting());
  const session = computed(() => activeChatSession(props.slug));
  const blockedReason = computed(() => compactionBlockedReason(props.slug));
  const telemetryRows = computed(() => buildContextTelemetryRows(snapshot()));
  const fillPct = computed(() => contextFillPercent(snapshot()));
  const autoEnabled = () => isAutoCompactEnabled();
  const thresholdPct = computed(() => snapshot().autoCompactThresholdPct);
  const showTick = computed(() => snapshot().maxTokens !== undefined && thresholdPct() !== undefined && autoEnabled());
  const showPercentLabel = computed(() => !compacting() && snapshot().level !== "normal");
  const triggerCompactText = computed(() => {
    const pct = snapshot().percentUsed;
    return pct !== undefined ? `${pct}%` : formatCompactTokens(snapshot().usedTokens);
  });
  const canContinue = computed(() => !isAgentBusy(props.slug) && !compacting() && (session()?.messages.length ?? 0) > 0);
  const a11yLabel = computed(() =>
    compacting() ? "Compacting context" : `Context usage ${contextHeaderRightText(snapshot())}`,
  );

  const handleCompact = () => {
    open.set(false);
    const res = compactChatSession(props.slug);
    if (!res.ok) showToast(res.reason, "info");
  };

  const handleContinueNewThread = () => {
    open.set(false);
    continueInNewChatSession(props.slug);
  };

  return (
    <If when={visible()}>
      <UiPopover
        open={open()}
        onOpenChange={(e) => {
          if (e.open) props.onBeforeOpen?.();
          open.set(e.open);
        }}
        placement="top"
        align="end"
        offset={6}
        closeOnEscape
        closeOnPressOutside
        popupClass={`w-64 border border-border p-2.5 rounded-[10px] ${SQUIRCLE} shadow-md`}
        trigger={
          <Button
            testID="chat-context-meter-trigger"
            accessibilityLabel={a11yLabel()}
            tooltip={toolTooltip(compacting() ? "Compacting context…" : `Context · ${contextHeaderRightText(snapshot())}`, "top")}
            class={`h-7 px-1.5 shrink-0 flex-row items-center gap-1 rounded-md ${SQUIRCLE} bg-transparent hover:bg-field active:bg-selection-row`}
          >
            <If
              when={compacting()}
              else={<ContextRingIcon progress={fillPct() / 100} level={snapshot().level} size={14} />}
            >
              <ThinkingOrb active state="working" size={14} />
            </If>
            <If when={showPercentLabel()}>
              <Text
                class={`${chatCaption} tabular-nums`}
                classList={{
                  "text-warning": snapshot().level === "warning",
                  "text-destructive": snapshot().level === "critical",
                }}
              >
                {triggerCompactText()}
              </Text>
            </If>
          </Button>
        }
      >
        <View testID="chat-context-meter-popover" class="gap-1.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class={`text-foreground ${chatControl} font-[${token("weight-emphasis")}]`}>Context</Text>
            <Text class={`text-muted-foreground ${chatCaption} tabular-nums line-clamp-1`}>
              {contextHeaderRightText(snapshot())}
            </Text>
          </View>

          <View class="relative h-1.5 w-full rounded-full bg-slider-track overflow-hidden">
            <View class={`h-full rounded-full ${barFillClass(snapshot().level)}`} style={{ width: `${fillPct()}%` }} />
            <If when={showTick()}>
              <View class="absolute top-0 bottom-0 w-px bg-foreground/45" style={{ left: `${thresholdPct() ?? 80}%` }} />
            </If>
          </View>

          <Text class={`text-muted-foreground ${chatCaption} tabular-nums line-clamp-1`}>
            {contextThresholdCaption(snapshot(), autoEnabled(), Boolean(session()?.autoCompactPending))}
          </Text>

          <If when={telemetryRows().length > 0}>
            <UiDivider />
            <View class="gap-1">
              <Each of={telemetryRows()} key={(row) => row.label}>
                {(row) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class={`text-muted-foreground ${chatCaption}`}>{row().label}</Text>
                    <Text class={`text-foreground ${chatCaption} tabular-nums`}>{row().value}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <UiDivider />

          <View class="gap-0.5">
            <Button
              testID="chat-context-compact"
              accessibilityLabel="Compact context"
              disabled={Boolean(blockedReason())}
              onPress={handleCompact}
              class="h-7 w-full flex-row items-center justify-between gap-2 px-2 rounded-md hover:bg-field disabled:opacity-45"
            >
              <Text class={`text-foreground ${chatControl}`}>Compact context</Text>
              <Text class={`text-muted-foreground ${chatCaption} font-mono`}>/compact</Text>
            </Button>
            <If when={Boolean(blockedReason())}>
              <Text testID="chat-context-compact-reason" class={`px-2 pb-0.5 text-muted-foreground ${chatCaption}`}>
                {blockedReason() ?? ""}
              </Text>
            </If>

            <Button
              testID="chat-context-continue"
              accessibilityLabel="Continue in new thread"
              disabled={!canContinue()}
              onPress={handleContinueNewThread}
              class="h-7 w-full flex-row items-center justify-between gap-2 px-2 rounded-md hover:bg-field disabled:opacity-45"
            >
              <Text class={`text-foreground ${chatControl}`}>Continue in new thread</Text>
            </Button>

            <View class="h-7 flex-row items-center justify-between gap-2 px-2 rounded-md">
              <Text class={`text-foreground ${chatControl}`}>Auto-compact</Text>
              <Switch
                testID="chat-context-autocompact-switch"
                accessibilityLabel="Auto-compact"
                checked={autoEnabled()}
                onChange={(e) => setAutoCompactEnabled(e.checked)}
                trackClass="h-[18px] w-9 rounded-full bg-slider-track p-0.5 transition-colors checked:bg-accent"
                thumbClass="h-3.5 w-5 rounded-full bg-switch-thumb shadow-xs transition-transform checked:translate-x-3"
              />
            </View>
          </View>
        </View>
      </UiPopover>
    </If>
  );
}

function ChatComposerActionButton(props: {
  busy: boolean;
  canSend: boolean;
  canContinue: boolean;
  sendsToQueue: boolean;
  onSend: () => void;
  onContinue: () => void;
  onStop: () => void;
}) {
  return (
    <If
      when={props.busy && !props.canSend}
      else={
        <If
          when={!props.busy && !props.canSend && props.canContinue}
          else={
            <Button
              testID="chat-send" accessibilityLabel={props.sendsToQueue ? "Queue message" : "Send"} disabled={!props.canSend}
              tooltip={props.busy ? toolTooltip(props.sendsToQueue ? `Queue message (${formatShortcut("mod+enter")})` : `Steer (${formatShortcut("enter")})`, "top") : undefined}
              onPress={props.onSend}
              class="size-7 shrink-0 items-center justify-center disabled:opacity-35 rounded-full"
              classList={{ "bg-accent": props.canSend && props.sendsToQueue, "bg-primary": props.canSend && !props.sendsToQueue, "bg-field": !props.canSend }}
            >
              <UiIcon name={props.sendsToQueue ? "ListPlus" : "Send"} size={props.sendsToQueue ? 14 : 12.5} tone={sendButtonTone(props.canSend, props.sendsToQueue)} />
            </Button>
          }
        >
          <Button
            testID="chat-continue-turn"
            accessibilityLabel="Continue turn"
            tooltip={toolTooltip("Continue turn", "top")}
            onPress={props.onContinue}
            class="size-7 shrink-0 items-center justify-center pl-0.5 bg-accent hover:opacity-90 transition-transform duration-150 active:scale-[0.96] rounded-full"
          >
            <UiIcon name="Play" size={14.5} tone="accent-foreground" strokeWidth={1.75} />
          </Button>
        </If>
      }
    >
      <Button accessibilityLabel="Stop turn" onPress={props.onStop} class="size-7 shrink-0 items-center justify-center bg-primary transition-transform duration-150 active:scale-[0.96] rounded-full">
        <UiIcon name="Square" size={11} tone="primary-foreground" />
      </Button>
    </If>
  );
}

function ChatComposerToolbar(props: {
  slug: string; busy: boolean; canSend: boolean; canContinue: boolean; sendsToQueue: boolean; attachingFile?: boolean;
  squadPickerOpen?: boolean; modelPickerOpen?: boolean;
  onAttachFiles: () => void; onToggleSquad: () => void; onToggleModel: () => void;
  onOpenContextMeter?: () => void;
  onSend: () => void; onContinue: () => void; onStop: () => void;
}) {
  const activeHarnessBadge = computed(() => customHarnessBadge(activeAcpHarness()));
  const compactModelName = () =>
    formatCompactModelName(activeAgentModel().label, { harnessLabel: agentHarnessLabel(activeAcpHarness()) });
  const compactEffortLabel = () =>
    formatCompactEffortLabel(activeReasoningEffort(), effortsForHarness(activeAcpHarness()));
  return (
    <View class="flex-row items-center justify-between gap-1.5 min-w-0">
      <View class="flex-row items-center gap-1 shrink-0">
        <UiIconButton
          testID="chat-attach-file"
          icon="Paperclip"
          size={13.5}
          disabled={props.attachingFile}
          accessibilityLabel="Attach file"
          tooltip="Attach file"
          tooltipPlacement="top"
          onPress={props.onAttachFiles}
        />
        <Button
          testID="chat-squad-trigger" accessibilityLabel="Configure Parallel Squad"
          tooltip={toolTooltip(isSquadModeEnabled() ? `Parallel Squad on (${configuredSquadSlots().length} players). Click to configure.` : "Parallel Squad. Configure multi-agent turns.", "top")}
          onPress={props.onToggleSquad}
          class="h-6.5 shrink-0 flex-row items-center gap-1.5 pl-2 pr-1.5 rounded-full border"
          classList={{ "border-accent bg-accent/12": isSquadModeEnabled() || Boolean(props.squadPickerOpen), "border-transparent bg-transparent hover:bg-muted": !isSquadModeEnabled() && !props.squadPickerOpen }}
        >
          <View class="flex-row items-center">
            <Each of={configuredSquadSlots()} key={(s) => s.id}>
              {(slot, idx) => <View class="size-1.5 rounded-full" classList={{ "-ml-0.5": idx() > 0 }} style={{ backgroundColor: slot().color }} />}
            </Each>
          </View>
          <Text class={chatCaption} classList={{ "text-accent font-medium": isSquadModeEnabled(), "text-muted-foreground": !isSquadModeEnabled() }}>
            {isSquadModeEnabled() ? `Squad · ${configuredSquadSlots().length}` : "Squad"}
          </Text>
          <UiIcon name="ChevronDown" size={10.5} tone={isSquadModeEnabled() || Boolean(props.squadPickerOpen) ? "accent" : "icon-muted"} />
        </Button>
      </View>

      <View class="flex-row items-center gap-1.5 flex-1 min-w-0 justify-end">
        <Button testID="chat-model-trigger" accessibilityLabel="Select agent and model" onPress={props.onToggleModel} class={`h-7 max-w-full min-w-0 shrink flex-row items-center gap-1.5 px-2 bg-transparent hover:bg-muted rounded-md ${SQUIRCLE}`}>
          <HarnessBadgeIcon harness={harnessIconId(activeAcpHarness())} badge={activeHarnessBadge()} compact badgeTestID="chat-model-provider-badge" />
          <View class="min-w-0 shrink flex-row items-center gap-1.5">
            <Text class={`min-w-0 shrink text-foreground ${chatCaption} line-clamp-1`}>{compactModelName()}</Text>
            <If when={Boolean(compactEffortLabel())}>
              <Text class={`shrink-0 text-muted-foreground/65 ${chatCaption} line-clamp-1`}>{compactEffortLabel() ?? ""}</Text>
            </If>
          </View>
        </Button>

        <ChatContextMeter slug={props.slug} onBeforeOpen={props.onOpenContextMeter} />

        <ChatComposerActionButton
          busy={props.busy}
          canSend={props.canSend}
          canContinue={props.canContinue}
          sendsToQueue={props.sendsToQueue}
          onSend={props.onSend}
          onContinue={props.onContinue}
          onStop={props.onStop}
        />
      </View>
    </View>
  );
}

function ChatMessageRow(props: {
  slug: string; msg: ChatMessage; classes: ReturnType<typeof chatMessageClasses>; busy: boolean;
  onAttachPrompt: (card: McpSearchCard) => void; onAttachFrame: (card: McpSearchCard) => void; onPreviewCard: (card: McpSearchCard) => void;
}) {
  const isUser = () => props.msg.role === "user";
  const isSystem = () => props.msg.role === "system";
  const hasSteps = () => (props.msg.steps?.length ?? 0) > 0;
  const hasMcpCards = () => (props.msg.mcpCards?.length ?? 0) > 0;
  const activity = computed(() => props.msg.activity ?? EMPTY_ACTIVITY);
  const changes = () => props.msg.changes ?? [];
  const isTurnRunning = () => props.msg.turnStatus === "running";
  const interruptedNotice = computed(() =>
    isSystem() && !props.msg.compaction && !hasSteps() ? parseInterruptedSystemNotice(props.msg.content) : null,
  );
  const hovered = signal(false);
  const userCopied = signal(false);
  const showUserActions = () => hovered() || userCopied();
  const pillsExpanded = signal(false);
  const userParsed = computed(() => (isUser() ? parseUserMessagePills(props.msg.content, props.slug) : { pills: [], text: props.msg.content }));
  const elementPills = computed(() => userParsed().pills.filter((p) => p.kind === "element"));
  const nonElementPills = computed(() => userParsed().pills.filter((p) => p.kind !== "element"));
  const collapseElements = () => elementPills().length > 3;
  const turnDuration = () => (isTurnRunning() ? runningTurnDurationMs(props.slug, props.msg.id, props.msg.stepDurationMs ?? 0) : (props.msg.stepDurationMs ?? 0));
  const assistantContent = () => {
    if (!isTurnRunning()) return props.msg.content;
    const live = streamingAssistantText(props.slug, props.msg.id);
    return live ? `${props.msg.content}${live}` : props.msg.content;
  };
  const hasAssistantContent = computed(() => Boolean(assistantContent().trim()));
  const canStepTurn = () => {
    const id = props.msg.turnCheckpointId;
    if (!id || projectBySlug(props.slug)?.source !== "rust") return true;
    return props.msg.reverted ? topRedoTurnId() === id : topUndoTurnId() === id;
  };
  const turnUndoTooltip = () => {
    if (props.busy || canStepTurn()) return undefined;
    return !props.msg.reverted && canUndo()
      ? `Undo newer changes first (${formatShortcut("mod+z")})`
      : "History is only available in the current session";
  };

  return (
    <View class="mb-3 gap-1.5">
      <If when={props.msg.handoff}>{(change) => <ChatHandoffDivider handoff={change()} />}</If>

      <If when={isUser()}>
        <View class="items-end gap-0.5" onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
          <If when={props.msg.guidance}>
            <View testID={props.msg.guidance === "steered" ? "steered-message" : "unconfirmed-steer-message"} class="flex-row items-center gap-1 pr-1 pb-0.5">
              <UiIcon name="CornerUpRight" size={11} tone="icon-muted" />
              <Text class={`text-muted-foreground ${chatCaption}`}>{props.msg.guidance === "steered" ? "Steer" : "Steer unconfirmed"}</Text>
            </View>
          </If>
          <View class={`bg-field px-3 py-2 max-w-[86%] rounded-xl ${SQUIRCLE}`}>
            <If when={userParsed().pills.length > 0}>
              <View testID="chat-user-pills" class="flex-row flex-wrap gap-1.5" classList={{ "mb-1.5": Boolean(userParsed().text.trim()) }}>
                <If
                  when={collapseElements()}
                  else={
                    <Each of={userParsed().pills} key={(pill) => `${pill.kind}:${pill.raw}`}>
                      {(pill) => (
                        <View tooltip={toolTooltip(pill().raw)} class="max-w-full flex-row items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5">
                          <UiIcon name={pill().kind === "frame" ? "Frame" : "Layers"} size={11} tone="icon-muted" />
                          <Text class={`min-w-0 shrink text-muted-foreground ${chatCaption} line-clamp-1`}>{pill().label}</Text>
                        </View>
                      )}
                    </Each>
                  }
                >
                  <Button
                    testID="chat-user-elements-toggle"
                    accessibilityLabel={`Toggle ${elementPills().length} selected elements`}
                    onPress={() => pillsExpanded.update((v) => !v)}
                    class="max-w-full flex-row items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5 hover:bg-muted"
                  >
                    <UiIcon name="Sliders" size={11} tone="icon-muted" />
                    <Text class={`min-w-0 shrink text-muted-foreground ${chatCaption} tabular-nums line-clamp-1`}>{`${elementPills().length} elements`}</Text>
                    <UiIcon name={pillsExpanded() ? "ChevronDown" : "ChevronRight"} size={10} tone="icon-muted" />
                  </Button>
                  <Each of={nonElementPills()} key={(pill) => `${pill.kind}:${pill.raw}`}>
                    {(pill) => (
                      <View tooltip={toolTooltip(pill().raw)} class="max-w-full flex-row items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5">
                        <UiIcon name="Frame" size={11} tone="icon-muted" />
                        <Text class={`min-w-0 shrink text-muted-foreground ${chatCaption} line-clamp-1`}>{pill().label}</Text>
                      </View>
                    )}
                  </Each>
                  <If when={pillsExpanded()}>
                    <View class="w-full flex-row flex-wrap gap-1 pt-0.5">
                      <Each of={elementPills()} key={(pill) => pill.raw}>
                        {(pill) => (
                          <View tooltip={toolTooltip(pill().raw)} class="max-w-full flex-row items-center gap-1 rounded-md border border-hairline bg-card px-1.5 py-0.5">
                            <Text class={`min-w-0 shrink text-muted-foreground ${chatCaption} line-clamp-1`}>{pill().label}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </If>
              </View>
            </If>
            <If when={Boolean(userParsed().text.trim())}>
              <TextView
                markdown={userParsed().text}
                options={USER_MESSAGE_MARKDOWN_OPTIONS}
                extensions={USER_MESSAGE_SKILL_EXTENSIONS}
                selectable
                contextMenu={CHAT_TEXT_CONTEXT_MENU}
                codeBlockActions={CHAT_CODE_BLOCK_ACTIONS}
                classes={props.classes.user}
              />
            </If>
          </View>
          <View class="flex-row items-center gap-1 pr-0.5 transition-opacity duration-150" classList={{ "opacity-100": showUserActions(), "opacity-0": !showUserActions() }} style={{ pointerEvents: showUserActions() ? "auto" : "none" }}>
            <ChatCopyButton
              testID={`chat-copy-user-${props.msg.id}`}
              text={props.msg.content}
              label="Copy message"
              labelSide="left"
              onCopiedChange={(value) => userCopied.set(value)}
            />
          </View>
        </View>
      </If>

      <If when={!isUser() && !isSystem()}>
        <View class="gap-1.5 px-0.5">
          <If when={activity().length > 0 || isTurnRunning() || Boolean(props.msg.usage)}>
            <AgentActivityDisclosure
              steps={activity()}
              running={isTurnRunning()}
              durationMs={turnDuration()}
              usage={props.msg.usage}
              compacting={isTurnRunning() && isSessionCompacting(props.slug)}
            />
          </If>
          <If when={hasMcpCards()}>
            <McpReferenceCardGrid slug={props.slug} cards={props.msg.mcpCards ?? []} onAttachPrompt={props.onAttachPrompt} onAttachFrame={props.onAttachFrame} onPreview={props.onPreviewCard} />
          </If>
          <If when={hasAssistantContent()}>
            <View class="gap-1">
              <If
                when={isTurnRunning()}
                else={<TextView markdown={props.msg.content} selectable links="open" contextMenu={CHAT_TEXT_CONTEXT_MENU} codeBlockActions={CHAT_CODE_BLOCK_ACTIONS} classes={props.classes.assistant} />}
              >
                <Text class={`flex-1 ${chatControl} text-foreground`}>{assistantContent()}</Text>
              </If>
            </View>
          </If>
          <If when={!isTurnRunning() && Boolean(props.msg.content.trim())}>
            <View class="flex-row items-center gap-1.5">
              <ChatCopyButton
                testID={`chat-copy-reply-${props.msg.id}`}
                text={props.msg.content}
                label="Copy reply"
              />
            </View>
          </If>
          <If when={!isTurnRunning() && Boolean(props.msg.turnCheckpointId) && changes().length > 0}>
            <TurnChangesBar
              slug={props.slug}
              changes={changes()}
              reverted={Boolean(props.msg.reverted)}
              disabled={props.busy || !canStepTurn()}
              undoTooltip={turnUndoTooltip()}
              onUndo={() => toggleTurnUndo(props.slug, props.msg.id)}
            />
          </If>
          <If when={isTurnRunning() && (hasMcpCards() || hasAssistantContent())}>
            <LiveTurnStatusStrip
              steps={activity()}
              durationMs={turnDuration()}
              compacting={isSessionCompacting(props.slug)}
            />
          </If>
        </View>
      </If>

      <If when={props.msg.compaction}>{(compaction) => <ChatCompactionDivider compaction={compaction()} />}</If>

      <If when={interruptedNotice()}>
        {(notice) => <ChatTurnInterruptedDivider label={notice().label} detail={notice().detail} />}
      </If>

      <If when={isSystem() && !props.msg.compaction && !interruptedNotice()}>
        <View class={`gap-1.5 rounded-lg ${SQUIRCLE}`} classList={{ "bg-field p-2.5": !hasSteps(), "px-1 py-1": hasSteps() }}>
          <If when={hasSteps()}><CollapsibleTraceCard steps={props.msg.steps ?? []} durationMs={props.msg.stepDurationMs} /></If>
          <If when={Boolean(props.msg.content.trim())}><TextView markdown={props.msg.content} selectable links="open" contextMenu={CHAT_TEXT_CONTEXT_MENU} codeBlockActions={CHAT_CODE_BLOCK_ACTIONS} classes={props.classes.system} /></If>
        </View>
      </If>
    </View>
  );
}

export function ChatDrawer(props: {
  active?: boolean; slug: string; docked?: boolean;
  modelPickerOpen?: boolean; onModelPickerOpenChange?: (open: boolean) => void;
  squadPickerOpen?: boolean; onSquadPickerOpenChange?: (open: boolean) => void;
}) {
  const messageClasses = computed(chatMessageClasses);
  const chatDraft = signal("");
  const historyOpen = signal(false);
  const attachedFiles = signal<ChatAttachedFile[]>([]);
  const attachingFiles = signal(false);
  const dismissedAutocompleteDraft = signal<string | null>(null);
  const autocompleteIndex = signal(0);
  const composerFooterHeight = signal(96);
  const scrolledUp = signal(false);
  const composerHeight = signal(32);
  const composerFocused = signal(false);
  const queueModifier = signal(false);

  let unbindQueue: (() => void) | undefined;
  let chatList: ListRef | undefined;
  let composerInput: InputRef | undefined;
  let composerWrapRef: ViewRef | undefined;
  let focusFrame: number | undefined;

  const clearQueueShortcut = () => { composerFocused.set(false); unbindQueue?.(); unbindQueue = undefined; };
  cleanup(() => { clearQueueShortcut(); cancelAnimationFrame(focusFrame); });

  const focusComposerAt = (expectedDraft: string) => {
    cancelAnimationFrame(focusFrame);
    focusFrame = requestAnimationFrame(() => {
      focusFrame = undefined;
      if (chatDraft() !== expectedDraft) return;
      composerInput?.focus();
      composerInput?.setSelection(expectedDraft.length);
    });
  };

  const pendingQuestion = () => pendingQuestionForProject(props.slug);
  const pendingQuestions = () => { const q = pendingQuestion(); return q ? [q] : []; };
  effect(() => { if (pendingQuestion()) historyOpen.set(false); });

  const allSkills = computed(() => skillsForProject(props.slug));
  const allMentions = computed(() => collectPageMentions(props.slug));
  const activeAutocomplete = computed<ActiveAutocomplete | null>(() => {
    if (historyOpen() || props.active === false) return null;
    const draft = chatDraft();
    if (dismissedAutocompleteDraft() === draft) return null;
    const skillTrigger = parseComposerSkillTrigger(draft);
    if (skillTrigger) {
      const skills = allSkills();
      return { kind: "skill", query: skillTrigger.query, trigger: skillTrigger, totalCount: skills.length, items: filterSkills(skills, skillTrigger.query, 25) };
    }
    const mentionTrigger = parseComposerMentionTrigger(draft);
    if (mentionTrigger) {
      const mentions = allMentions();
      return { kind: "mention", query: mentionTrigger.query, trigger: mentionTrigger, totalCount: mentions.length, items: filterMentionItems(mentions, mentionTrigger.query, 25) };
    }
    return null;
  });

  const dismissAutocomplete = () => { if (activeAutocomplete()) dismissedAutocompleteDraft.set(chatDraft()); };
  const toggleModelPicker = (open: boolean) => { if (open) { props.onSquadPickerOpenChange?.(false); dismissAutocomplete(); } props.onModelPickerOpenChange?.(open); };
  const toggleSquadPicker = (open: boolean) => { if (open) { props.onModelPickerOpenChange?.(false); dismissAutocomplete(); } props.onSquadPickerOpenChange?.(open); };

  const attachSkill = (skill: SkillSummary) => {
    const ac = activeAutocomplete();
    const draft = chatDraft();
    let nextDraft: string;
    if (ac?.kind === "skill") {
      nextDraft = replaceComposerSkillTrigger(draft, ac.trigger, skill.name);
    } else {
      nextDraft = draft && !/\s$/.test(draft) ? `${draft} $${skill.name} ` : `${draft}$${skill.name} `;
    }
    dismissedAutocompleteDraft.set(null);
    styleComposerTokens();
    chatDraft.set(nextDraft);
    focusComposerAt(nextDraft);
  };

  const selectMention = (item: ChatMentionItem) => {
    const ac = activeAutocomplete();
    const draft = chatDraft();
    let nextDraft: string;
    if (ac?.kind === "mention") {
      nextDraft = replaceComposerMentionTrigger(draft, ac.trigger, item.token);
    } else {
      nextDraft = draft && !/\s$/.test(draft) ? `${draft} ${item.token} ` : `${draft}${item.token} `;
    }
    dismissedAutocompleteDraft.set(null);
    styleComposerTokens();
    chatDraft.set(nextDraft);
    focusComposerAt(nextDraft);
  };

  const moveAutocomplete = (delta: number) => {
    const count = activeAutocomplete()?.items.length ?? 0;
    if (count > 0) autocompleteIndex.update((idx) => (idx + delta + count) % count);
  };

  const acceptAutocomplete = (): boolean => {
    const ac = activeAutocomplete();
    if (!ac || ac.items.length === 0) return false;
    const idx = autocompleteIndex();
    switch (ac.kind) {
      case "skill": { const chosen = ac.items[idx] ?? ac.items[0]; if (chosen) attachSkill(chosen); return Boolean(chosen); }
      case "mention": { const chosen = ac.items[idx] ?? ac.items[0]; if (chosen) selectMention(chosen); return Boolean(chosen); }
      default: return assertNever(ac);
    }
  };

  const composerInputId = () => `chat-composer-input-${props.slug}`;
  const styleComposerTokens = () => {
    const spec = `${token("accent")}|${token("foreground")}`;
    if (isLinuxOs()) {
      nativeStyleComposerNode(composerWrapRef, spec);
    } else {
      nativeStyleComposerTokens(composerInputId(), spec);
    }
  };

  let lastSlug = props.slug;
  effect(() => {
    const slug = props.slug;
    if (slug !== lastSlug) { lastSlug = slug; dismissedAutocompleteDraft.set(null); autocompleteIndex.set(0); }
    if (slug) untracked(() => prewarmHarnessCatalogs(slug));
    if (props.active !== false) loadSkillsForProject(slug);
  });

  effect(() => {
    if (props.active === false) return;
    void composerInputId();
    void chatDraft();
    void composerHeight();
    void colorScheme();
    styleComposerTokens();
  });

  const autocompleteOpen = computed(() => activeAutocomplete() !== null);
  let lastAutocompleteQueryKey = "";
  effect(() => {
    const ac = activeAutocomplete();
    if (!ac) {
      lastAutocompleteQueryKey = "";
      return;
    }
    const queryKey = `${ac.kind}:${ac.query}`;
    if (queryKey !== lastAutocompleteQueryKey) {
      lastAutocompleteQueryKey = queryKey;
      autocompleteIndex.set(0);
    }
    if (ac.kind === "skill") loadSkillsForProject(props.slug);
    if (props.modelPickerOpen) props.onModelPickerOpenChange?.(false);
    if (props.squadPickerOpen) props.onSquadPickerOpenChange?.(false);
  });

  effect(() => { if (autocompleteIndex() >= (activeAutocomplete()?.items.length ?? 0)) autocompleteIndex.set(0); });

  effect(() => {
    if (!autocompleteOpen()) return;
    try {
      const unbindArrows = keymap.bind(
        { up: () => moveAutocomplete(-1), down: () => moveAutocomplete(1) },
        { when: "always", overFocused: true, repeat: true },
      );
      const unbindActions = keymap.bind(
        {
          tab: () => { acceptAutocomplete(); },
          enter: () => { if (!acceptAutocomplete()) { dismissAutocomplete(); submitChat(); } },
          escape: () => dismissAutocomplete(),
        },
        { when: "always", overFocused: true },
      );
      cleanup(() => { unbindArrows(); unbindActions(); });
    } catch {}
  });

  const isBusy = computed(() => isAgentBusy(props.slug));
  const handoff = computed(() => pendingChatHandoff(props.slug));
  const canSend = computed(() => Boolean(chatDraft().trim()) || attachedFiles().length > 0);
  const desktopWindow = isDesktopOs() ? currentWindow() : undefined;
  const pollsNativeModifier = isMacOs() || isWindowsOs();
  const sendsToQueue = () => isBusy() && (queueModifier() || currentFollowUpMode() === "queue" || !canSteerActiveChat(props.slug));
  const queueKeyHeld = (m: ModifierFlagsLike) => isPrimaryModifier(m);

  effect(() => {
    if (!composerFocused() || !isBusy() || !canSend() || (desktopWindow && !desktopWindow.state()?.focused)) {
      queueModifier.set(false);
      return;
    }
    if (!pollsNativeModifier) return;
    const readCommand = () => queueModifier.set(nativeCommandKeyHeld());
    readCommand();
    const interval = setInterval(readCommand, 120);
    cleanup(() => clearInterval(interval));
  });
  effect(() => { if (props.active === false) clearQueueShortcut(); });

  const scrollToLatest = (animated = true) => chatList?.scrollToEnd({ animated: animated && !reduceMotion() });
  const insertComposerText = (text: string) => {
    const draft = chatDraft();
    const next = draft && !/\s$/.test(draft) ? `${draft} ${text}` : draft + text;
    historyOpen.set(false);
    chatDraft.set(next);
    focusComposerAt(next);
  };
  effect(() => {
    if (props.active === false || !pendingComposerInsert()) return;
    const snippet = consumeComposerInsert();
    if (snippet) insertComposerText(snippet.replace(/^(@ref:\S+) \([^\n]*\)\s*$/, "$1 "));
  });

  const selectionSig = computed(() => {
    const rev = canvasSelectionRevision();
    const els = pickedElements().map((e) => e.selector).join("\0");
    return `${rev}|${selectedFrameIds().join(",")}|${els}`;
  });
  let lastSelSig = untracked(selectionSig);
  effect(() => {
    const sig = selectionSig();
    if (sig !== lastSelSig) { lastSelSig = sig; clearDismissedChatContext(); }
  });
  const frameTitleById = computed<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const f of projectBySlug(props.slug)?.project.frames ?? []) map.set(f.id, f.title);
    return map;
  });
  const selectionContexts = computed(() => collectSelectionContexts(props.slug, frameTitleById()));
  const submitChat = (mode?: "queue") => {
    const raw = chatDraft().trim();
    const files = attachedFiles();
    if (!raw && files.length === 0) return;
    const compactMatch = /^\/compact(?:\s+([\s\S]*))?$/i.exec(raw);
    if (compactMatch && files.length === 0) {
      const focus = compactMatch[1]?.trim() || undefined;
      const res = compactChatSession(props.slug, focus);
      if (!res.ok) {
        showToast(res.reason, "info");
        return;
      }
      queueModifier.set(false);
      chatDraft.set("");
      attachedFiles.set([]);
      dismissedAutocompleteDraft.set(null);
      historyOpen.set(false);
      return;
    }
    const baseText = raw ? prependSelectionContexts(raw, selectionContexts()) : prependSelectionContexts("Inspect the attached files.", selectionContexts());
    const withSkills = prepareChatSubmissionWithSkills(props.slug, baseText, []);
    const prepared = prepareChatSubmissionWithAttachments(withSkills.prompt, raw ? withSkills.displayText : "", files);
    if (!submitAcpChatMessage(props.slug, { prompt: prepared.prompt, text: prepared.displayText, displayText: prepared.displayText, mode })) return;
    queueModifier.set(false);
    chatDraft.set("");
    attachedFiles.set([]);
    dismissedAutocompleteDraft.set(null);
    historyOpen.set(false);
  };

  const attachLocalPaths = (paths: readonly string[]) => {
    if (paths.length === 0) return;
    historyOpen.set(false);
    attachedFiles.update((prev) => mergeAttachedFiles(prev, paths));
    focusComposerAt(chatDraft());
  };

  const handleAttachFiles = () => {
    if (attachingFiles()) return;
    attachingFiles.set(true);
    const defaultDir = projectBySlug(props.slug)?.projectDir ?? "";
    void nativePickOpenFiles("Attach", defaultDir)
      .then((paths) => attachLocalPaths(paths))
      .catch((err) => showToast(`Could not attach file: ${err instanceof Error ? err.message : String(err)}`, "error"))
      .finally(() => attachingFiles.set(false));
  };

  const handleComposerFileDrop: NonNullable<ViewProps["onFileDrop"]> = (e) => {
    const paths = e.uris.map(parseDroppedFileUri).filter((p): p is string => Boolean(p));
    if (paths.length === 0) {
      showToast("Drop a local file to attach it to chat.", "info");
      return;
    }
    attachLocalPaths(paths);
  };
  const handleAttachPrompt = (card: McpSearchCard) => insertComposerText(`@ref:${card.referenceId ?? card.id} `);
  const handleAttachFrame = (card: McpSearchCard) => attachFrameReference(props.slug, card);
  const handlePreviewCard = (card: McpSearchCard) => {
    const src = cardThumbnailUrl(props.slug, card) ?? card.thumbnailUrl ?? "";
    if (!src) { showToast("No preview image available for this reference.", "info"); return; }
    openReferencePreview({
      id: card.id, title: card.title, src, app: card.app, platform: card.platform,
      onPinToCanvas: () => handleAttachFrame(card), onAttachPrompt: () => handleAttachPrompt(card),
    });
  };

  const messages = computed(() => chatForProject(props.slug));
  const visibleMessages = computed(() => filterRedundantSystemErrors(messages()));
  const hasMessages = computed(() => visibleMessages().length > 0);
  const sessionId = computed(() => activeChatSessionId(props.slug));
  const lastUserMessageId = computed(() => {
    const list = messages();
    for (let i = list.length - 1; i >= 0; i--) if (list[i]?.role === "user") return list[i]?.id ?? null;
    return null;
  });
  const continuableAssistantId = computed(() => {
    if (isBusy()) return null;
    const list = messages();
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m) continue;
      if (m.role === "assistant") return shouldOfferContinueForMessage(m, true) ? m.id : null;
      if (m.role === "user") return null;
    }
    return null;
  });
  const handleContinueTurn = () => {
    const assistantMsgId = continuableAssistantId();
    if (!assistantMsgId || isBusy()) return;
    const prompt = buildContinuePrompt(messages(), assistantMsgId);
    if (!submitAcpChatMessage(props.slug, { prompt, text: prompt, displayText: prompt })) return;
    historyOpen.set(false);
  };

  let previousSession = sessionId();
  let previousUserMessage = lastUserMessageId();
  effect(() => {
    if (props.active === false) return;
    const currentSession = sessionId();
    const currentUserMessage = lastUserMessageId();
    const changedSession = currentSession !== previousSession;
    const submitted = currentUserMessage !== null && currentUserMessage !== previousUserMessage;
    previousSession = currentSession;
    previousUserMessage = currentUserMessage;
    if (!changedSession && !submitted) return;
    if (changedSession) {
      scrolledUp.set(false);
      attachedFiles.set([]);
    }
    const frame = requestAnimationFrame(() => scrollToLatest(!changedSession));
    return () => cancelAnimationFrame(frame);
  });

  cleanup(() => clearActiveChatTextSelection());
  const handleNewChat = () => { clearActiveChatTextSelection(); createNewChatSession(props.slug); historyOpen.set(false); };
  const skillAc = () => { const ac = activeAutocomplete(); return ac?.kind === "skill" ? ac : null; };
  const mentionAc = () => { const ac = activeAutocomplete(); return ac?.kind === "mention" ? ac : null; };

  return (
    <View testID="chat-drawer" class="flex-1 min-h-0 bg-sidebar border-r border-hairline">
      <ChatDrawerHeader
        slug={props.slug} historyOpen={historyOpen()}
        onToggleHistory={() => historyOpen.update((v) => !v)} onBack={() => historyOpen.set(false)} onNewChat={handleNewChat}
      />

      <View class="flex-1 min-h-0 pb-3 gap-2.5">
        <If
          when={historyOpen()}
          else={
            <View class="relative flex-1 min-h-0 gap-2.5">
              <ChatPermissionsBanner slug={props.slug} />

              <View class="relative flex-1 min-h-0">
                <If
                  when={hasMessages()}
                  else={
                    <View class="flex-1 min-h-0 items-center justify-center gap-1.5 px-6">
                      <Text class={`text-foreground text-center ${chatBody} font-[${token("weight-emphasis")}]`}>Start on a blank canvas</Text>
                      <Text class={`max-w-[244px] text-muted-foreground text-center ${chatControl}`}>Describe a screen, drop a reference, or use @ and $ skills.</Text>
                    </View>
                  }
                >
                  <View
                    selectable
                    onSelectionChange={(e) => setActiveChatTextSelection(e.text)}
                    class="flex-1 min-h-0"
                  >
                    <List
                      ref={(node) => { chatList = node; }} testID="chat-message-list" each={visibleMessages()} keyExtractor={(m) => m.id}
                      estimatedItemSize={CHAT_ESTIMATED_ITEM_SIZE} initialScrollAtEnd maintainVisibleContentPosition={CHAT_SCROLL_ANCHOR}
                      onScroll={({ contentSize, offset, size }) => { scrolledUp.set(contentSize.height - size.height - offset.y > CHAT_BOTTOM_THRESHOLD); }}
                      scrollbar={SUBTLE_SCROLLBAR_THEME} contentClass="px-3 pt-3 pb-1" class="flex-1 min-h-0 px-0"
                      footer={() => <If when={handoff()}>{(change) => <ChatHandoffDivider handoff={change()} pending />}</If>}
                    >
                      {(msg) => (
                        <ChatMessageRow
                          slug={props.slug} msg={msg()} classes={messageClasses()} busy={isBusy()}
                          onAttachPrompt={handleAttachPrompt} onAttachFrame={handleAttachFrame} onPreviewCard={handlePreviewCard}
                        />
                      )}
                    </List>
                  </View>
                </If>
                <If when={scrolledUp() && hasMessages()}>
                  <Button testID="chat-scroll-to-end" accessibilityLabel="Scroll to latest" onPress={() => scrollToLatest()} class="absolute bottom-1 self-center z-10 flex-row items-center gap-1 rounded-full border border-hairline bg-card px-2.5 py-1 hover:bg-muted">
                    <UiIcon name="ChevronDown" size={12} tone="icon" />
                    <Text class={`text-foreground ${chatControl}`}>Scroll to latest</Text>
                  </Button>
                </If>
              </View>

              <Each of={pendingQuestions()} key={(q) => q.id}>
                {(question) => (
                  <View class="px-3">
                    <AgentQuestionCard question={question()} onAnswer={(response) => respondAcpQuestion(props.slug, question().id, response)} />
                  </View>
                )}
              </Each>

              <ChatSkillPicker
                open={skillAc() !== null} docked bottomOffset={composerFooterHeight() + 8}
                query={skillAc()?.query ?? ""} totalCount={skillAc()?.totalCount ?? 0} skills={skillAc()?.items ?? []}
                selectedIndex={autocompleteIndex()} onHoverIndex={(idx) => autocompleteIndex.set(idx)} onSelect={attachSkill} onClose={dismissAutocomplete}
              />
              <ChatMentionPicker
                open={mentionAc() !== null} docked bottomOffset={composerFooterHeight() + 8}
                query={mentionAc()?.query ?? ""} totalCount={mentionAc()?.totalCount ?? 0} items={mentionAc()?.items ?? []}
                selectedIndex={autocompleteIndex()} onHoverIndex={(idx) => autocompleteIndex.set(idx)} onSelect={selectMention} onClose={dismissAutocomplete}
              />

              <View
                onLayout={({ bounds }) => { const h = Math.ceil(bounds.size.height); if (h > 0 && h !== composerFooterHeight()) composerFooterHeight.set(h); }}
                class="gap-1.5 px-3"
              >
                <ChatPendingQueue slug={props.slug} />
                <ChatSquadRoster slug={props.slug} />

                <View
                  testID="chat-composer-shell"
                  onFileDrop={handleComposerFileDrop}
                  style={{ ...glassStyle(), borderColor: undefined }}
                  class={`border border-composer-border focus-within:border-composer-border-focus p-2 gap-1.5 rounded-xl ${SQUIRCLE}`}
                >
                  <ChatContextStrip
                    contexts={selectionContexts()}
                    files={attachedFiles()}
                    onRemoveFile={(path) => attachedFiles.update((prev) => prev.filter((item) => item.path !== path))}
                  />

                  <View
                    testID={composerInputId()}
                    ref={(r) => {
                      composerWrapRef = r;
                      if (isLinuxOs() && r) styleComposerTokens();
                    }}
                    class="w-full min-w-0"
                  >
                    <Input
                      ref={(node) => { composerInput = node; }} value={chatDraft()}
                      onChange={({ value }) => { if (dismissedAutocompleteDraft() !== null && value !== dismissedAutocompleteDraft()) dismissedAutocompleteDraft.set(null); chatDraft.set(value); }}
                      onSubmit={() => { if (!acceptAutocomplete()) submitChat(); }}
                      onFocus={() => {
                        composerFocused.set(true);
                        styleComposerTokens();
                        unbindQueue ??= keymap.bind("mod+enter", () => submitChat("queue"), { when: "always", overFocused: true });
                      }}
                      onBlur={clearQueueShortcut}
                      onKeyDown={(e) => { if (!pollsNativeModifier) queueModifier.set(queueKeyHeld(e.modifiers)); }}
                      onKeyUp={(e) => { if (!pollsNativeModifier) queueModifier.set(queueKeyHeld(e.modifiers)); }}
                      multiline submitBehavior="submit"
                      onContentSizeChange={({ size }) => composerHeight.set(Math.min(96, Math.max(32, Math.ceil(size.height) + 8)))}
                      placeholder="Ask anything. @ frames, $ skills" accessibilityLabel="Ask the agent…"
                      style={{ height: composerHeight() }} class={`w-full min-w-0 bg-transparent px-1.5 py-1 text-foreground ${chatBody}`}
                    />
                  </View>

                  <ChatComposerToolbar
                    slug={props.slug} busy={isBusy()} canSend={canSend()} canContinue={continuableAssistantId() !== null}
                    sendsToQueue={sendsToQueue()} attachingFile={attachingFiles()}
                    squadPickerOpen={props.squadPickerOpen} modelPickerOpen={props.modelPickerOpen}
                    onAttachFiles={handleAttachFiles}
                    onToggleSquad={() => toggleSquadPicker(!props.squadPickerOpen)}
                    onToggleModel={() => toggleModelPicker(!props.modelPickerOpen)}
                    onOpenContextMeter={() => {
                      props.onModelPickerOpenChange?.(false);
                      props.onSquadPickerOpenChange?.(false);
                      dismissAutocomplete();
                    }}
                    onSend={() => { const held = pollsNativeModifier ? isBusy() && nativeCommandKeyHeld() : queueModifier(); submitChat(held ? "queue" : undefined); }}
                    onContinue={handleContinueTurn}
                    onStop={() => cancelActiveTurn(props.slug)}
                  />
                </View>
              </View>
            </View>
          }
        >
          <ChatHistoryPanel slug={props.slug} onSelectSession={() => historyOpen.set(false)} onNewChat={handleNewChat} />
        </If>
      </View>
    </View>
  );
}
