import { computed, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { formatTurnTelemetry, formatTurnUsageStats } from "../store";
import type { AgentActivityStep, TraceStep, TurnUsage } from "../types";
import { UiIcon } from "../ui";
import { classifyActivity } from "../ui/activity-classifier";
import { ThinkingOrb } from "../ui/ThinkingOrb";
import { orbStateForActivity } from "../ui/thinking-orbs-engine";

export interface TimelineStepItem {
  id: string; label: string; kind?: string; meta?: string; detail?: string; status: "running" | "done" | "error";
}

interface DisplayTimelineRow {
  id: string; label: string; kind?: string; meta: string | null;
  status: "running" | "done" | "error"; inspectText: string | null; isProse: boolean;
}

const MCP_SCHEMA_RE = /^(?:File|Read)\s+.*[\\/]mcp[\\/]([^\\/\s]+)[\\/]([^\\/\s]+)\.json$/i;
const INTERNAL_NOISE_RE = /^(?:Reusing warm agent session|Run update_steps|update_steps|Starting agent session)$/i;
const captionCls = "text-(--type-caption-size)/(--type-caption-leading)";
const THINKING_PLACEHOLDER: DisplayTimelineRow = {
  id: "working-placeholder", label: "Thinking…", kind: "think", meta: null, status: "running", inspectText: null, isProse: true,
};

export function formatActivityDuration(ms?: number, running = false): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return running ? "" : "< 1s";
  if (!running && ms < 60_000) return `${Math.min(59.9, Math.round(ms / 100) / 10)}s`;
  const totalSec = running ? Math.floor(ms / 1000) : Math.round(ms / 1000);
  return totalSec < 60 ? `${totalSec}s` : `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
}

const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/i, "");
const isNoiseStep = (step: TimelineStepItem) => INTERNAL_NOISE_RE.test(step.label.trim());
const isSchemaStep = (step: TimelineStepItem) => MCP_SCHEMA_RE.test(step.label.trim()) || /^Tool schema\s*·/i.test(step.label.trim());
const isPureReadStep = (step: TimelineStepItem) =>
  step.status !== "error" && !isSchemaStep(step) &&
  ((step.kind ?? "").trim().toLowerCase() === "read" || /^(?:File|Read)\s+\S/i.test(step.label.trim()));

function formatSchemaName(label: string): string {
  const trimmed = label.trim();
  const match = trimmed.match(MCP_SCHEMA_RE);
  return match ? `${match[1]}/${match[2]}` : trimmed.replace(/^Tool schema\s*·\s*/i, "");
}

function formatStepLabel(label: string): string {
  const trimmed = label.trim();
  const mcpSchema = trimmed.match(MCP_SCHEMA_RE);
  if (mcpSchema) return `Tool schema · ${mcpSchema[1]}/${mcpSchema[2]}`;
  const longPath = trimmed.match(/^(File|Read|Write|Edit)\s+(\.\.[\\/].+|\/(?:Users|home|tmp|var|opt)[\\/].+|[A-Za-z]:[\\/].+)$/);
  return longPath ? `${longPath[1]} ${longPath[2].split(/[\\/]/).filter(Boolean).slice(-2).join("/")}` : trimmed;
}

function cleanStepMeta(label: string, meta?: string): string | null {
  const trimmed = meta?.trim() ?? "";
  if (!trimmed || trimmed === "." || trimmed === "/" || trimmed === "\\" || trimmed === label || label.endsWith(trimmed)) return null;
  const noExt = stripExt(trimmed);
  if (noExt && (label.endsWith(noExt) || label.includes(noExt))) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const isDeepPath =
    trimmed.startsWith("../../../") ||
    trimmed.startsWith("..\\..\\..\\") ||
    ((trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) && parts.length > 3);
  if (isDeepPath) {
    const tail = parts.slice(-2).join("/");
    return !tail || label.endsWith(tail) || label.includes(stripExt(tail)) ? null : tail;
  }
  return trimmed;
}

function resolveGroupStatus(items: TimelineStepItem[]): "running" | "done" | "error" {
  if (items.some((s) => s.status === "running")) return "running";
  return items.some((s) => s.status === "error") ? "error" : "done";
}

function buildInspectText(step: TimelineStepItem, displayLabel: string): string | null {
  if (step.kind === "think") return step.meta?.trim() || step.detail?.trim() || null;
  const detail = step.detail?.trim();
  if (detail) return detail;
  const rawLabel = step.label.trim();
  const rawMeta = step.meta?.trim() ?? "";
  const parts: string[] = [];
  if (rawLabel.length > 44 || rawLabel !== displayLabel) parts.push(rawLabel);
  if (rawMeta && rawMeta !== "." && !rawLabel.includes(rawMeta)) parts.push(rawMeta);
  return parts.length > 0 ? parts.join("\n") : null;
}

function toDisplayRow(step: TimelineStepItem): DisplayTimelineRow {
  const formatted = formatStepLabel(step.label);
  const isThink = step.kind === "think";
  const label = isThink && step.status === "done" && /^Thinking(?:…|\.\.\.)?$/i.test(formatted) ? "Thought" : formatted;
  return {
    id: step.id,
    label,
    kind: step.kind,
    meta: isThink ? null : cleanStepMeta(label, step.meta),
    status: step.status,
    inspectText: buildInspectText(step, label),
    isProse: isThink,
  };
}

const COLLAPSE_RULES: ReadonlyArray<{
  matches: (step: TimelineStepItem) => boolean; minRun: number; buildRow: (group: TimelineStepItem[]) => DisplayTimelineRow;
}> = [
  {
    matches: isSchemaStep,
    minRun: 2,
    buildRow: (group) => {
      const names = group.map((g) => formatSchemaName(g.label));
      return {
        id: `schemas:${group[0]?.id ?? "group"}`, label: `Loaded ${group.length} tool schemas`, kind: "schema",
        meta: `${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}`,
        status: resolveGroupStatus(group), inspectText: names.join("\n"), isProse: false,
      };
    },
  },
  {
    matches: isPureReadStep,
    minRun: 3,
    buildRow: (group) => ({
      id: `reads:${group[0]?.id ?? "group"}`, label: `Read ${group.length} files`, kind: "read", meta: null,
      status: resolveGroupStatus(group),
      inspectText: group.map((g) => {
        const lbl = formatStepLabel(g.label).replace(/^(?:File|Read)\s+/i, "");
        return g.meta && !lbl.includes(g.meta) ? `${lbl} (${g.meta})` : lbl;
      }).join("\n"),
      isProse: false,
    }),
  },
];

function buildDisplayRows(rawSteps: TimelineStepItem[]): DisplayTimelineRow[] {
  const nonNoise = rawSteps.filter((s) => !isNoiseStep(s));
  const source = nonNoise.length > 0 ? nonNoise : rawSteps;
  const rows: DisplayTimelineRow[] = [];
  let i = 0;
  while (i < source.length) {
    const step = source[i];
    if (!step) break;
    const rule = COLLAPSE_RULES.find((r) => r.matches(step));
    if (rule) {
      let j = i + 1;
      while (j < source.length) {
        const next = source[j];
        if (!next || !rule.matches(next)) break;
        j++;
      }
      if (j - i >= rule.minRun) { rows.push(rule.buildRow(source.slice(i, j))); i = j; continue; }
    }
    rows.push(toDisplayRow(step));
    i++;
  }
  return rows;
}

export function currentLiveStepSummary(steps: AgentActivityStep[], compacting = false): { label: string; kind?: string } {
  if (compacting) return { label: "Compacting context…", kind: "compaction" };
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || isNoiseStep(step) || step.status !== "running") continue;
    if (step.kind === "compaction") {
      return { label: "Compacting context…", kind: "compaction" };
    }
    if (step.kind === "think") {
      const preview = step.meta?.replace(/\s+/g, " ").trim();
      return { label: preview ? preview.slice(0, 72) : "Thinking…", kind: "think" };
    }
    return { label: formatStepLabel(step.label), kind: step.kind };
  }
  return { label: "Thinking…", kind: "think" };
}

export function LiveTurnStatusStrip(props: { steps: AgentActivityStep[]; durationMs: number; compacting?: boolean }) {
  const current = computed(() => currentLiveStepSummary(props.steps, Boolean(props.compacting)));
  const dur = computed(() => formatActivityDuration(props.durationMs, true));
  return (
    <View testID="chat-live-status-strip" class="flex-row items-center gap-1.5 pt-0.5 min-w-0">
      <ThinkingOrb active state={orbStateForActivity(current().label, current().kind)} size={14} />
      <Text class={`flex-1 min-w-0 text-muted-foreground ${captionCls} line-clamp-1`}>{current().label}</Text>
      <If when={Boolean(dur())}>
        <Text class={`shrink-0 text-muted-foreground/80 ${captionCls} tabular-nums`}>{dur()}</Text>
      </If>
    </View>
  );
}

function stepStatusTextClass(status: DisplayTimelineRow["status"]): string {
  if (status === "running") return "text-foreground/90";
  return status === "error" ? "text-destructive" : "text-muted-foreground";
}

function TimelineStepRow(props: { row: DisplayTimelineRow }) {
  const expanded = signal(false);
  const canExpand = () => Boolean(props.row.inspectText);
  const isExpanded = () => canExpand() && expanded();
  const hasMeta = () => Boolean(props.row.meta) && !isExpanded();
  const iconTone = () => (props.row.status === "error" ? "destructive" : "icon-muted");

  const rowContent = (
    <View class="flex-1 min-w-0 flex-row items-center gap-2">
      <View class="w-4 h-4 shrink-0 items-center justify-center">
        <UiIcon name={classifyActivity(props.row.label, props.row.kind).icon} size={13} tone={iconTone()} />
      </View>
      <View class="flex-1 min-w-0 overflow-hidden flex-row items-baseline gap-1.5">
        <Text class={`${stepStatusTextClass(props.row.status)} ${hasMeta() ? "shrink-0 max-w-[70%]" : "flex-1 shrink min-w-0"} ${captionCls} line-clamp-1`}>
          {props.row.label}
        </Text>
        <If when={hasMeta()}>
          <Text class={`flex-1 shrink min-w-0 text-muted-foreground/75 ${captionCls} line-clamp-1`}>{props.row.meta ?? ""}</Text>
        </If>
      </View>
      <If when={props.row.status === "running" || props.row.status === "error" || canExpand()}>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={props.row.status === "running"}>
            <ThinkingOrb active state={orbStateForActivity(props.row.label, props.row.kind)} size={12.5} />
          </If>
          <If when={props.row.status === "error"}>
            <UiIcon name="AlertTriangle" size={12} tone="destructive" strokeWidth={1.85} />
          </If>
          <If when={canExpand()}>
            <UiIcon name={isExpanded() ? "ChevronDown" : "ChevronRight"} size={10.5} tone="icon-muted" />
          </If>
        </View>
      </If>
    </View>
  );

  return (
    <View class="flex-col">
      <If
        when={canExpand()}
        else={<View class="min-h-6 flex-row items-center">{rowContent}</View>}
      >
        <Button
          accessibilityLabel={`Inspect ${props.row.label}`}
          selected={isExpanded()}
          onPress={() => expanded.update((v) => !v)}
          class="w-full min-w-0 min-h-6 flex-row items-center bg-transparent hover:opacity-80"
        >
          {rowContent}
        </Button>
      </If>
      <If when={isExpanded() && Boolean(props.row.inspectText)}>
        <View class="pl-6 pt-0.5 pb-1.5 pr-1">
          <Text
            class={
              props.row.isProse
                ? "text-foreground/85 text-(--type-caption-size)/[18px]"
                : "text-muted-foreground font-mono text-[11px]/[16px]"
            }
          >
            {props.row.inspectText ?? ""}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function ActivityTimelineCard(props: {
  testID: string; accessibilityLabel: string | ((summary: string) => string);
  summaryLabel: string | ((visibleCount: number) => string);
  steps: TimelineStepItem[]; running: boolean; usage?: TurnUsage; defaultOpen?: boolean;
}) {
  const open = signal(Boolean(props.defaultOpen));
  const telemetry = computed(() => formatTurnTelemetry(props.usage));
  const usageStats = computed(() => formatTurnUsageStats(props.usage));
  const displayRows = computed(() => buildDisplayRows(props.steps));
  const rows = computed<DisplayTimelineRow[]>(() => {
    if (props.steps.length > 0) return displayRows();
    return props.running ? [THINKING_PLACEHOLDER] : [];
  });
  const resolvedSummary = computed(() => (typeof props.summaryLabel === "function" ? props.summaryLabel(displayRows().length) : props.summaryLabel));
  const resolvedA11y = computed(() => (typeof props.accessibilityLabel === "function" ? props.accessibilityLabel(resolvedSummary()) : props.accessibilityLabel));

  return (
    <View class="gap-1.5" testID={props.testID}>
      <Button onPress={() => open.update((v) => !v)} accessibilityLabel={resolvedA11y()} selected={open()} class="self-start min-h-6 flex-row flex-wrap items-center gap-1.5 rounded-md hover:opacity-80 focus-visible:bg-field">
        <If when={props.running}>
          <ThinkingOrb active state="working" size={14} />
        </If>
        <Text class={`${props.running ? "text-foreground" : "text-muted-foreground"} ${captionCls} line-clamp-1 tabular-nums`}>{resolvedSummary()}</Text>
        <If when={Boolean(telemetry())}>
          <Text class={`text-muted-foreground/60 ${captionCls}`}>·</Text>
          <Text class={`text-muted-foreground ${captionCls} line-clamp-1 tabular-nums`}>{telemetry()?.summary ?? ""}</Text>
        </If>
        <UiIcon name={open() ? "ChevronDown" : "ChevronRight"} size={11} tone="icon-muted" />
      </Button>
      <If when={open() && (rows().length > 0 || usageStats().length > 0)}>
        <View testID={`${props.testID}-body`} class="border-t border-hairline/55 pt-1.5 gap-0.5">
          <If when={rows().length > 0}>
            <View class="gap-0.5">
              <Each of={rows()} key={(s) => s.id}>{(s) => <TimelineStepRow row={s()} />}</Each>
            </View>
          </If>
          <If when={usageStats().length > 0}>
            <View class="border-t border-hairline/55 pt-1.5 mt-1 flex-row flex-wrap items-center gap-x-3 gap-y-1">
              <Each of={usageStats()} key={(stat) => stat.label}>
                {(stat) => (
                  <View class="flex-row items-baseline gap-1">
                    <Text class="text-muted-foreground/75 text-[11px]/[14px]">{stat().label}</Text>
                    <Text class="text-foreground/85 text-[11px]/[14px] tabular-nums">{stat().value}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

const formatStepsCount = (count: number) => `${count} ${count === 1 ? "step" : "steps"}`;

export function CollapsibleTraceCard(props: { steps: TraceStep[]; durationMs?: number }) {
  const isRunning = () => props.steps.some((s) => s.status === "running");
  return (
    <ActivityTimelineCard
      testID="chat-trace-card" accessibilityLabel={(summary) => `Toggle ${summary}`}
      summaryLabel={(visibleCount) => {
        const dur = formatActivityDuration(props.durationMs, isRunning());
        const stepPart = formatStepsCount(visibleCount || props.steps.length);
        if (dur && !isRunning()) return `Worked for ${dur} · ${stepPart}`;
        return dur ? `${stepPart} · ${dur}` : stepPart;
      }}
      steps={props.steps} running={isRunning()}
    />
  );
}

export function AgentActivityDisclosure(props: {
  steps: AgentActivityStep[];
  running: boolean;
  durationMs: number;
  usage?: TurnUsage;
  compacting?: boolean;
}) {
  const isCompacting = () =>
    Boolean(props.compacting) || props.steps.some((s) => s.kind === "compaction" && s.status === "running");
  const isActive = () => props.running || isCompacting();

  return (
    <ActivityTimelineCard
      testID="chat-activity-disclosure" accessibilityLabel="Agent activity"
      summaryLabel={(visibleCount) => {
        const dur = formatActivityDuration(props.durationMs, isActive());
        if (isCompacting()) return dur ? `Compacting context… · ${dur}` : "Compacting context…";
        const stepPart = visibleCount > 0 ? ` · ${formatStepsCount(visibleCount)}` : "";
        if (props.running) return `Working${stepPart}${dur ? ` · ${dur}` : ""}`;
        return dur ? `Worked for ${dur}${stepPart}` : `Activity${stepPart}`;
      }}
      steps={props.steps} running={isActive()} usage={props.usage}
    />
  );
}
