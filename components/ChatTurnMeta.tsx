import { signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import {
  agentHarnessLabel, customHarnessBadge, formatCompactTokens, harnessIconId, projectBySlug, selectPreviewFrame,
} from "../store";
import type { ChatCompaction, ChatHandoff, TurnChange } from "../types";
import { basenamePath, HarnessBadgeIcon, UiButton, UiIcon, SQUIRCLE } from "../ui";
import { formatCompactModelName } from "./model-label";

const captionCls = "text-(--type-caption-size)/(--type-caption-leading)";

export function TurnChangesBar(props: {
  slug: string; changes: TurnChange[]; reverted: boolean; disabled: boolean; undoTooltip?: string; onUndo: () => void;
}) {
  const expanded = signal(false);

  const headerLabel = () => {
    const count = props.changes.length;
    const base = `${count} ${count === 1 ? "file" : "files"} changed`;
    if (count !== 1) return base;
    const raw = props.changes[0]?.path ?? "";
    const fileName = basenamePath(raw) || raw;
    return fileName ? `${base} · ${fileName}` : base;
  };

  const focusFileOnCanvas = (changePath: string) => {
    const frames = projectBySlug(props.slug)?.project.frames ?? [];
    const normalized = changePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const match = frames.find((f) => f.file === normalized || normalized.endsWith(`/${f.file}`) || f.file.endsWith(`/${normalized}`));
    if (match) selectPreviewFrame(match);
  };

  return (
    <View testID="chat-turn-changes" class={`border border-hairline bg-field/80 rounded-lg ${SQUIRCLE} overflow-hidden`}>
      <View class="flex-row items-center justify-between gap-2 px-2 py-1">
        <Button
          accessibilityLabel={expanded() ? "Hide changed files" : "Show changed files"} selected={expanded()}
          onPress={() => expanded.update((v) => !v)}
          class="flex-1 min-w-0 min-h-5 flex-row items-center gap-1 rounded-md hover:opacity-80"
        >
          <UiIcon name={expanded() ? "ChevronDown" : "ChevronRight"} size={11} tone="icon-muted" />
          <Text class={`flex-1 min-w-0 text-left text-muted-foreground ${captionCls} line-clamp-1 tabular-nums`}>{headerLabel()}</Text>
        </Button>
        <UiButton label={props.reverted ? "Redo" : "Undo"} size="sm" variant="ghost" tooltip={props.undoTooltip} class="hover:bg-muted h-6 px-2" disabled={props.disabled} onPress={props.onUndo} />
      </View>
      <If when={expanded()}>
        <View class="border-t border-hairline/70 px-2 py-1 gap-0.5">
          <Each of={props.changes} key={(c) => `${c.action}:${c.path}`}>
            {(change) => (
              <Button accessibilityLabel={`Focus ${change().path}`} onPress={() => focusFileOnCanvas(change().path)} class="min-h-5.5 flex-row items-center justify-between gap-2 rounded px-1 hover:bg-muted/60">
                <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                  <UiIcon name="FileText" size={11.5} tone="icon-muted" />
                  <Text class="flex-1 min-w-0 text-left text-foreground/90 font-mono text-[11px]/[15px] line-clamp-1">{change().path}</Text>
                </View>
                <Text class="shrink-0 text-muted-foreground/80 text-[10px]/[14px]">{change().action}</Text>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function ChatHandoffDivider(props: { handoff: ChatHandoff; pending?: boolean }) {
  const label = () => (props.pending ? "Context handoff pending" : "Context handoff");
  const fromLabel = () =>
    formatCompactModelName(props.handoff.from.label, { harnessLabel: agentHarnessLabel(props.handoff.from.harness) });
  const toLabel = () =>
    formatCompactModelName(props.handoff.to.label, { harnessLabel: agentHarnessLabel(props.handoff.to.harness) });
  const fromBadge = () => customHarnessBadge(props.handoff.from.harness);
  const toBadge = () => customHarnessBadge(props.handoff.to.harness);
  return (
    <View
      testID={props.pending ? "chat-handoff-pending" : "chat-handoff"}
      accessibilityLabel={`${label()}. ${fromLabel()} to ${toLabel()}.`}
      class="min-w-0 flex-row items-center gap-1 py-1.5"
    >
      <View class="h-px min-w-1.5 flex-1 bg-hairline" />
      <UiIcon name="ArrowLeftRight" size={12} tone="icon-muted" />
      <Text class={`shrink-0 text-muted-foreground ${captionCls} line-clamp-1`}>{label()}</Text>
      <HarnessBadgeIcon
        harness={harnessIconId(props.handoff.from.harness)}
        badge={fromBadge()}
        size={13}
        badgeTestID="chat-handoff-from-badge"
      />
      <Text class={`min-w-0 shrink text-foreground ${captionCls} line-clamp-1`}>{fromLabel()}</Text>
      <Text class={`shrink-0 text-muted-foreground ${captionCls}`}>to</Text>
      <HarnessBadgeIcon
        harness={harnessIconId(props.handoff.to.harness)}
        badge={toBadge()}
        size={13}
        badgeTestID="chat-handoff-to-badge"
      />
      <Text class={`min-w-0 shrink text-accent ${captionCls} line-clamp-1`}>{toLabel()}</Text>
      <View class="h-px min-w-1.5 flex-1 bg-hairline" />
    </View>
  );
}

function formatCompactionLabel(compaction: ChatCompaction): string {
  const before = compaction.beforeTokens;
  const after = compaction.afterTokens;
  if (before && before > 0 && after && after > 0) {
    return `Context compacted · ${formatCompactTokens(before)} to ${formatCompactTokens(after)}`;
  }
  if (before && before > 0) {
    return `Context compacted · ${formatCompactTokens(before)}`;
  }
  return "Context compacted";
}

export interface InterruptedSystemNotice {
  label: string;
  detail?: string;
}

const INTERRUPTED_ONLY_RE = /^(Turn cancelled|Run interrupted)\.?$/i;
const INTERRUPTED_DETAIL_RE = /^(Turn cancelled|Run interrupted)\s*(?:·|:)\s*(.+)$/i;

export function parseInterruptedSystemNotice(content: string): InterruptedSystemNotice | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const plain = INTERRUPTED_ONLY_RE.exec(trimmed);
  if (plain?.[1]) return { label: plain[1] };
  const detailed = INTERRUPTED_DETAIL_RE.exec(trimmed);
  if (detailed?.[1] && detailed[2]) {
    const detail = detailed[2].trim().replace(/\.$/, "");
    return detail ? { label: detailed[1], detail } : { label: detailed[1] };
  }
  return null;
}

export function ChatTurnInterruptedDivider(props: { label: string; detail?: string }) {
  const a11y = () => (props.detail ? `${props.label} · ${props.detail}` : props.label);
  return (
    <View
      testID="chat-turn-interrupted"
      accessibilityLabel={a11y()}
      class="min-w-0 flex-row items-center gap-2 py-1.5"
    >
      <View class="h-px min-w-3 flex-1 bg-hairline" />
      <View class="min-w-0 shrink flex-row items-center gap-1.5">
        <UiIcon name="StopCircle" size={12.5} tone="icon-muted" />
        <Text class={`shrink-0 text-muted-foreground ${captionCls} font-[${token("weight-emphasis")}] line-clamp-1`}>
          {props.label}
        </Text>
        <If when={Boolean(props.detail)}>
          <Text class={`shrink-0 text-muted-foreground/55 ${captionCls}`}>·</Text>
          <Text class={`min-w-0 shrink text-muted-foreground/75 ${captionCls} line-clamp-1`}>
            {props.detail ?? ""}
          </Text>
        </If>
      </View>
      <View class="h-px min-w-3 flex-1 bg-hairline" />
    </View>
  );
}

export function ChatCompactionDivider(props: { compaction: ChatCompaction }) {
  const expanded = signal(false);
  const label = () => formatCompactionLabel(props.compaction);
  const summaryText = () => props.compaction.summary?.trim() ?? "";
  const hasSummary = () => Boolean(summaryText());

  return (
    <View testID="chat-compaction-divider" accessibilityLabel={label()} class="gap-1.5 py-1.5">
      <View class="min-w-0 flex-row items-center gap-1.5">
        <View class="h-px min-w-1.5 flex-1 bg-hairline" />
        <If
          when={hasSummary()}
          else={<Text class={`shrink-0 text-muted-foreground ${captionCls} tabular-nums line-clamp-1`}>{label()}</Text>}
        >
          <Button
            testID="chat-compaction-toggle"
            accessibilityLabel={expanded() ? "Hide compacted context summary" : "Show compacted context summary"}
            selected={expanded()}
            onPress={() => expanded.update((v) => !v)}
            class="min-w-0 shrink flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-muted"
          >
            <Text class={`min-w-0 shrink text-muted-foreground ${captionCls} tabular-nums line-clamp-1`}>{label()}</Text>
            <UiIcon name={expanded() ? "ChevronDown" : "ChevronRight"} size={10} tone="icon-muted" />
          </Button>
        </If>
        <View class="h-px min-w-1.5 flex-1 bg-hairline" />
      </View>
      <If when={expanded() && hasSummary()}>
        <View testID="chat-compaction-summary" class={`rounded-lg ${SQUIRCLE} border border-hairline bg-field/80 px-2.5 py-2`}>
          <Text class={`text-muted-foreground ${captionCls}`}>{summaryText()}</Text>
        </View>
      </If>
    </View>
  );
}
