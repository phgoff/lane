import type { ChatMessage, TurnCost, TurnUsage } from "../types";

function finiteNonNegative(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function finitePositive(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function isPlainObject(v: unknown): v is object {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseCost(v: unknown): TurnCost | undefined {
  if (!isPlainObject(v)) return undefined;
  const amount = "amount" in v ? finiteNonNegative(v.amount) : undefined;
  const currency = "currency" in v && typeof v.currency === "string" ? v.currency.trim() : "";
  if (amount === undefined || !currency) return undefined;
  return { amount, currency };
}

function compactUsage(candidate: TurnUsage): TurnUsage | undefined {
  const clean: TurnUsage = {};
  if (candidate.inputTokens !== undefined) clean.inputTokens = candidate.inputTokens;
  if (candidate.outputTokens !== undefined) clean.outputTokens = candidate.outputTokens;
  if (candidate.cachedReadTokens !== undefined) clean.cachedReadTokens = candidate.cachedReadTokens;
  if (candidate.cachedWriteTokens !== undefined) clean.cachedWriteTokens = candidate.cachedWriteTokens;
  if (candidate.thoughtTokens !== undefined) clean.thoughtTokens = candidate.thoughtTokens;
  if (candidate.totalTokens !== undefined) clean.totalTokens = candidate.totalTokens;
  if (candidate.contextUsed !== undefined) clean.contextUsed = candidate.contextUsed;
  if (candidate.contextSize !== undefined) clean.contextSize = candidate.contextSize;
  if (candidate.cost !== undefined) clean.cost = candidate.cost;
  return Object.keys(clean).length ? clean : undefined;
}

const USAGE_NUMBER_KEYS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
  "contextUsed",
  "contextSize",
] as const;

export function mergeTurnUsage(
  base: TurnUsage | undefined,
  next: TurnUsage | undefined,
): TurnUsage | undefined {
  if (!base && !next) return undefined;
  const merged: TurnUsage = { cost: next?.cost ?? base?.cost };
  for (const key of USAGE_NUMBER_KEYS) {
    const value = next?.[key] ?? base?.[key];
    if (value !== undefined) merged[key] = value;
  }
  return compactUsage(merged);
}

export function parseUsagePayload(rawJson: string): TurnUsage | undefined {
  try {
    const raw: unknown = JSON.parse(rawJson);
    if (!isPlainObject(raw)) return undefined;
    return compactUsage({
      inputTokens: "inputTokens" in raw ? finiteNonNegative(raw.inputTokens) : undefined,
      outputTokens: "outputTokens" in raw ? finiteNonNegative(raw.outputTokens) : undefined,
      cachedReadTokens: "cachedReadTokens" in raw ? finiteNonNegative(raw.cachedReadTokens) : undefined,
      cachedWriteTokens: "cachedWriteTokens" in raw ? finiteNonNegative(raw.cachedWriteTokens) : undefined,
      thoughtTokens: "thoughtTokens" in raw ? finiteNonNegative(raw.thoughtTokens) : undefined,
      totalTokens: "totalTokens" in raw ? finiteNonNegative(raw.totalTokens) : undefined,
      contextUsed: "contextUsed" in raw ? finiteNonNegative(raw.contextUsed) : undefined,
      contextSize: "contextSize" in raw ? finitePositive(raw.contextSize) : undefined,
      cost: "cost" in raw ? parseCost(raw.cost) : undefined,
    });
  } catch {
    return undefined;
  }
}

export function reportedTokenTotal(usage: TurnUsage | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.totalTokens !== undefined) return usage.totalTokens;
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.cachedReadTokens === undefined &&
    usage.cachedWriteTokens === undefined &&
    usage.thoughtTokens === undefined
  ) {
    return undefined;
  }
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cachedReadTokens ?? 0) +
    (usage.cachedWriteTokens ?? 0) +
    (usage.thoughtTokens ?? 0)
  );
}

function promptInputTokens(usage: TurnUsage): number {
  const read = usage.cachedReadTokens ?? 0;
  const input = usage.inputTokens ?? 0;
  const write = usage.cachedWriteTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const thought = usage.thoughtTokens ?? 0;

  let promptInput = input + read + write;
  if (usage.inputTokens !== undefined && usage.totalTokens !== undefined) {
    const exclusiveTotal = input + output + read + write + thought;
    const inclusiveTotal = input + output + thought;
    if (
      input >= read + write &&
      Math.abs(inclusiveTotal - usage.totalTokens) <
        Math.abs(exclusiveTotal - usage.totalTokens)
    ) {
      promptInput = input;
    }
  }
  return promptInput;
}

export function cacheHitPercent(usage: TurnUsage | undefined): number | undefined {
  if (!usage || usage.cachedReadTokens === undefined) return undefined;
  const promptInput = promptInputTokens(usage);
  if (promptInput <= 0) return undefined;
  return Math.round(Math.min(1, Math.max(0, usage.cachedReadTokens / promptInput)) * 100);
}

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return String(n);
  if (n < 100_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function formatTurnCost(cost: TurnCost): string {
  const currency = cost.currency.toUpperCase();
  if (currency === "USD") {
    if (cost.amount === 0) return "$0.00";
    if (cost.amount < 0.01) {
      return `$${cost.amount.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
    }
    return `$${cost.amount.toFixed(2)}`;
  }
  const formatted =
    cost.amount < 0.01 ? cost.amount.toFixed(4).replace(/0+$/, "") : cost.amount.toFixed(2);
  return `${formatted} ${cost.currency}`;
}

function buildTelemetrySummaryParts(
  usage: TurnUsage,
  total: number | undefined,
  cachePct: number | undefined,
): string[] {
  const parts: string[] = [];
  if (total !== undefined && total > 0) {
    parts.push(`${formatCompactTokens(total)} tok`);
  } else if (usage.contextUsed !== undefined && usage.contextUsed > 0) {
    parts.push(`${formatCompactTokens(usage.contextUsed)} ctx`);
  }
  if (cachePct !== undefined) {
    parts.push(`${cachePct}% cache`);
  }
  if (parts.length === 0 && usage.cost && usage.cost.amount > 0) {
    parts.push(formatTurnCost(usage.cost));
  }
  return parts;
}

function buildTelemetryDetailParts(
  usage: TurnUsage,
  total: number | undefined,
  cachePct: number | undefined,
): string[] {
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`in ${formatCompactTokens(usage.inputTokens)}`);
  if (usage.outputTokens !== undefined) parts.push(`out ${formatCompactTokens(usage.outputTokens)}`);
  if (usage.cachedReadTokens !== undefined) {
    const read = formatCompactTokens(usage.cachedReadTokens);
    parts.push(cachePct !== undefined ? `cache read ${read} (${cachePct}%)` : `cache read ${read}`);
  }
  if (usage.cachedWriteTokens !== undefined && usage.cachedWriteTokens > 0) {
    parts.push(`cache write ${formatCompactTokens(usage.cachedWriteTokens)}`);
  }
  if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
    parts.push(`thought ${formatCompactTokens(usage.thoughtTokens)}`);
  }
  if (total !== undefined && total > 0) parts.push(`total ${formatCompactTokens(total)}`);
  if (usage.contextUsed !== undefined && usage.contextUsed > 0) {
    const used = formatCompactTokens(usage.contextUsed);
    parts.push(usage.contextSize ? `context ${used}/${formatCompactTokens(usage.contextSize)}` : `context ${used}`);
  }
  if (usage.cost && usage.cost.amount > 0) parts.push(formatTurnCost(usage.cost));
  return parts;
}

export function formatTurnTelemetry(
  usage: TurnUsage | undefined,
): { summary: string; detail: string } | undefined {
  if (!usage) return undefined;
  const total = reportedTokenTotal(usage);
  const cachePct = cacheHitPercent(usage);
  const summaryParts = buildTelemetrySummaryParts(usage, total, cachePct);
  if (summaryParts.length === 0) return undefined;
  const detailParts = buildTelemetryDetailParts(usage, total, cachePct);
  const summary = summaryParts.join(" · ");
  return { summary, detail: detailParts.join(" · ") || summary };
}

export interface TurnUsageStat {
  label: string;
  value: string;
}

export function formatTurnUsageStats(usage: TurnUsage | undefined): TurnUsageStat[] {
  if (!usage) return [];
  const stats: TurnUsageStat[] = [];
  const cachePct = cacheHitPercent(usage);
  const total = reportedTokenTotal(usage);

  if (usage.inputTokens !== undefined && usage.inputTokens > 0) {
    stats.push({ label: "In", value: formatCompactTokens(usage.inputTokens) });
  }
  if (usage.outputTokens !== undefined && usage.outputTokens > 0) {
    stats.push({ label: "Out", value: formatCompactTokens(usage.outputTokens) });
  }
  if (usage.cachedReadTokens !== undefined && usage.cachedReadTokens > 0) {
    stats.push({
      label: "Cache",
      value:
        cachePct !== undefined
          ? `${formatCompactTokens(usage.cachedReadTokens)} (${cachePct}%)`
          : formatCompactTokens(usage.cachedReadTokens),
    });
  }
  if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
    stats.push({ label: "Thought", value: formatCompactTokens(usage.thoughtTokens) });
  }
  if (usage.contextUsed !== undefined && usage.contextUsed > 0) {
    stats.push({
      label: "Ctx",
      value: usage.contextSize
        ? `${formatCompactTokens(usage.contextUsed)}/${formatCompactTokens(usage.contextSize)}`
        : formatCompactTokens(usage.contextUsed),
    });
  } else if (total !== undefined && total > 0 && stats.length === 0) {
    stats.push({ label: "Total", value: formatCompactTokens(total) });
  }
  if (usage.cost && usage.cost.amount > 0) {
    stats.push({ label: "Cost", value: formatTurnCost(usage.cost) });
  }
  return stats;
}

export type ContextMeterLevel = "normal" | "warning" | "critical";

export interface SessionContextTotals {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  thoughtTokens: number;
  cost?: TurnCost;
  cacheHitPct?: number;
  turnsSinceCompaction: number;
}

export interface SessionContextSnapshot {
  usedTokens: number;
  maxTokens?: number;
  percentUsed?: number;
  autoCompactThresholdTokens: number;
  autoCompactThresholdPct?: number;
  level: ContextMeterLevel;
  totals: SessionContextTotals;
}

const ONE_MILLION_MARKER_RE = /(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/;

export function inferModelContextSize(modelId?: string | null): number | undefined {
  const raw = (modelId ?? "").trim().toLowerCase();
  if (!raw) return undefined;
  const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (bare.startsWith("claude-") || /^(?:fable|opus|sonnet|haiku)(?:\[|$)/.test(bare)) {
    return ONE_MILLION_MARKER_RE.test(bare) ? 1_000_000 : 200_000;
  }
  if (bare.startsWith("gemini-2.5") || bare.startsWith("gemini-3") || bare.startsWith("gemini-4")) {
    return 1_000_000;
  }
  if (bare.startsWith("gpt-5") || bare.startsWith("gpt-6") || bare.includes("codex")) {
    return 400_000;
  }
  if (bare.startsWith("grok")) {
    return 256_000;
  }
  return undefined;
}

function messagesAfterCompaction(
  messages: readonly ChatMessage[],
  compactedUpToMessageId?: string,
): readonly ChatMessage[] {
  if (!compactedUpToMessageId) return messages;
  const idx = messages.findIndex((m) => m.id === compactedUpToMessageId);
  return idx >= 0 ? messages.slice(idx + 1) : messages;
}

function resolveContextLevel(
  usedTokens: number,
  rawPct: number | undefined,
  threshold: number,
): ContextMeterLevel {
  if ((rawPct !== undefined && rawPct >= 90) || usedTokens >= threshold * 1.1) {
    return "critical";
  }
  if ((rawPct !== undefined && rawPct >= 75) || usedTokens >= threshold * 0.9) {
    return "warning";
  }
  return "normal";
}

interface UsageScanAccum {
  latestContextUsed?: number;
  latestContextSize?: number;
  latestFootprint?: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  thoughtTokens: number;
  cachePromptTokens: number;
  cacheReadForPct: number;
  costAmount: number;
  costCurrency?: string;
  mixedCurrency: boolean;
  turnsSinceCompaction: number;
}

function accumulateMessageUsage(acc: UsageScanAccum, usage: TurnUsage): void {
  if (usage.contextUsed !== undefined && usage.contextUsed > 0) {
    acc.latestContextUsed = usage.contextUsed;
  }
  if (usage.contextSize !== undefined && usage.contextSize > 0) {
    acc.latestContextSize = usage.contextSize;
  }
  const footprint = promptInputTokens(usage);
  if (footprint > 0) acc.latestFootprint = footprint;

  acc.inputTokens += usage.inputTokens ?? 0;
  acc.outputTokens += usage.outputTokens ?? 0;
  acc.cachedReadTokens += usage.cachedReadTokens ?? 0;
  acc.thoughtTokens += usage.thoughtTokens ?? 0;

  if (usage.cachedReadTokens !== undefined && footprint > 0) {
    acc.cachePromptTokens += footprint;
    acc.cacheReadForPct += usage.cachedReadTokens;
  }
  if (usage.cost && usage.cost.amount > 0) {
    if (!acc.costCurrency) {
      acc.costCurrency = usage.cost.currency;
      acc.costAmount = usage.cost.amount;
    } else if (acc.costCurrency === usage.cost.currency) {
      acc.costAmount += usage.cost.amount;
    } else {
      acc.mixedCurrency = true;
    }
  }
}

function buildSessionTotals(acc: UsageScanAccum): SessionContextTotals {
  const cacheHitPct =
    acc.cachePromptTokens > 0
      ? Math.round(Math.min(1, Math.max(0, acc.cacheReadForPct / acc.cachePromptTokens)) * 100)
      : undefined;
  const cost =
    !acc.mixedCurrency && acc.costCurrency && acc.costAmount > 0
      ? { amount: acc.costAmount, currency: acc.costCurrency }
      : undefined;
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cachedReadTokens: acc.cachedReadTokens,
    thoughtTokens: acc.thoughtTokens,
    ...(cost ? { cost } : {}),
    ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
    turnsSinceCompaction: acc.turnsSinceCompaction,
  };
}

export function deriveSessionContextSnapshot(
  messages: readonly ChatMessage[],
  modelId?: string | null,
  compactedUpToMessageId?: string,
): SessionContextSnapshot {
  const relevant = messagesAfterCompaction(messages, compactedUpToMessageId);
  const acc: UsageScanAccum = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    thoughtTokens: 0,
    cachePromptTokens: 0,
    cacheReadForPct: 0,
    costAmount: 0,
    mixedCurrency: false,
    turnsSinceCompaction: 0,
  };

  for (const msg of relevant) {
    if (msg.role === "assistant" && msg.turnStatus !== "running") {
      acc.turnsSinceCompaction += 1;
    }
    if (msg.usage) accumulateMessageUsage(acc, msg.usage);
  }

  const usedTokens = acc.latestContextUsed ?? acc.latestFootprint ?? 0;
  const maxTokens = acc.latestContextSize ?? inferModelContextSize(modelId);
  const autoCompactThresholdTokens = maxTokens
    ? Math.min(Math.round(maxTokens * 0.8), 400_000)
    : 220_000;
  const rawPct = maxTokens ? (usedTokens / maxTokens) * 100 : undefined;
  const percentUsed = rawPct !== undefined ? Math.min(100, Math.round(rawPct)) : undefined;
  const autoCompactThresholdPct = maxTokens
    ? Math.round((autoCompactThresholdTokens / maxTokens) * 100)
    : undefined;

  return {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(percentUsed !== undefined ? { percentUsed } : {}),
    autoCompactThresholdTokens,
    ...(autoCompactThresholdPct !== undefined ? { autoCompactThresholdPct } : {}),
    level: resolveContextLevel(usedTokens, rawPct, autoCompactThresholdTokens),
    totals: buildSessionTotals(acc),
  };
}
