import { batch, Clipboard, signal, untracked } from "nsh";
import {
  type AcpHarness, type AcpHarnessCatalog, type AcpHarnessInfo, type AcpQuestion, type AcpTurnEvent, type AcpTurnStatus,
  nativeAcpCancelTurn, nativeAcpListHarnesses, nativeAcpNextBatch, nativeAcpProbeHarness, nativeAcpReadCatalogCache,
  nativeAcpRefreshHarness, nativeAcpRespondPermission, nativeAcpRespondQuestion, nativeAcpStartTurn, nativeAcpSteer,
  nativeLoadChatHistory, nativeSaveChatHistory, nativeSetLastChatSelection, nativeToggleFavoriteModel,
  type PermissionDecision, type QuestionResponse,
} from "../bridge/acp";
import {
  nativeAcpResetChatSession, nativeGetSettings, nativeSaveSettings, nativeSetAutoApprove, type LaneSettings,
} from "../bridge/core";
import {
  nativeRaceDiscard, nativeRaceExportCard, nativeRaceList, nativeRaceMove, nativeRacePromoteWinner,
  nativeRaceRunCandidates, nativeRaceSetBlindMode, nativeRaceStartSlots, type RaceCandidate,
  type RaceSession, type RaceSlotInput,
} from "../bridge/race";
import { formatCompactModelName } from "../components/model-label";
import type {
  AgentActivityStep, ChatAgent, ChatCompaction, ChatHandoff, ChatMessage, ChatSession, DesignFrame, LayerNode, McpSearchCard,
  PickedElement, ReasoningEffort, TraceStep, TurnChange, TurnUsage,
} from "../types";
import { classifyCanvasActivity, formatSelectorLabel, type AgentCanvasActivity, type AgentCanvasPhase } from "../ui/activity-classifier";
import { basenamePath } from "../ui/platform";
import {
  clearAllAgentTargetsForProject, extractSelectorClues, finishAgentFrameWork, finishAllAgentWorkForProject,
  liveAgentTargetsForFrame, matchLayersForClues, reconcileAgentLayerDiff, setAgentBuildingTargets,
  snapshotAgentBeforeLayers, visibleCursorTargetsForFrame, type AgentElementTarget, type TargetAttribution,
} from "./agent-targets";
import { invalidateProjectCaches, projectBySlug, redoProject, syncHistoryFlags, syncProjectRevision, undoProject } from "./projects";
import { enrichPromptWithInlineSkills } from "./skills";
import { activeFrameId, activePageId, activeProjectSlug, currentPickedElement, layersForFrame, openChatDrawer, setSaveStatus, showToast } from "./ui";
import {
  deriveSessionContextSnapshot, formatCompactTokens, formatTurnCost, formatTurnTelemetry, formatTurnUsageStats,
  inferModelContextSize, mergeTurnUsage, parseUsagePayload,
  type ContextMeterLevel, type SessionContextSnapshot, type SessionContextTotals,
} from "./usage";

export {
  deriveSessionContextSnapshot, formatCompactTokens, formatTurnCost, formatTurnTelemetry, formatTurnUsageStats,
  inferModelContextSize, liveAgentTargetsForFrame, visibleCursorTargetsForFrame,
};
export type {
  AgentCanvasActivity, AgentCanvasPhase, AgentElementTarget, ContextMeterLevel, ReasoningEffort,
  SessionContextSnapshot, SessionContextTotals,
};

export interface PendingPermissionCard { turnId: string; permissionId: string; toolName: string; message: string; }
export interface AgentModelOption { id: string; label: string; harness: AcpHarness; provider: string; }
export interface SelectionContextChip {
  kind: "frame" | "element";
  targetKey: string;
  label: string;
  shortLabel: string;
  mentionToken: string;
  frameId?: string;
  frameTitle?: string;
}
export interface SquadSlotConfig { id: string; harness: AcpHarness; model: string; effort: string; color: string; }
export interface SquadPlayer {
  id: string; turnId: string; harness: AcpHarness; label: string; color: string;
  slotIndex: number; model: string;
  frameId: string; frameTitle: string; phase: AgentCanvasPhase; action: string;
  status: "running" | "done" | "error" | "cancelled";
}

interface ChatTarget { slug: string; chatId: string; }
interface ChatAgentSelection { agent: ChatAgent; model: string | null; effort: string; }
interface PendingChatMessage { id: number; chatId: string; prompt: string; text: string; displayText?: string; selection: ChatAgentSelection; }
interface ResolvedSquadSlot { harness: AcpHarness; label: string; model: string; effort: string; color: string; }

interface PendingSquadPlan { prompt: string; existingFrameIds?: ReadonlySet<string>; }

interface RunningTurn extends ChatTarget {
  turnId: string; assistantMsgId: string; agent: ChatAgent; steering: Map<number, PendingChatMessage>;
  startedAtMs: number; lastEventSeq: number; thoughtSegment: number; thoughtRawByStep: Map<string, string>;
  timer: ReturnType<typeof setTimeout>; elapsedTimer: ReturnType<typeof setInterval>;
  observedStatus: AcpTurnStatus; readingBatch: boolean; pendingText: string; liveText: string;
  hasRunningThoughtOrPhase: boolean;
  textFlushTimer: ReturnType<typeof setTimeout> | undefined; lastLiveSyncAt: number;
  knownFrameIds: Set<string>; pendingSquadPlan?: PendingSquadPlan; nativelyCompacted?: boolean;
}

interface RunningSquadWorker {
  slug: string; chatId: string; assistantMsgId: string; slotIndex: number; slot: ResolvedSquadSlot;
  player: SquadPlayer; lastEventSeq: number; observedStatus: AcpTurnStatus;
  timer: ReturnType<typeof setTimeout>; readingBatch: boolean; lastLiveSyncAt: number; summaryText: string;
}

interface SquadQueueState {
  userPrompt: string; chatId: string; assistantMsgId: string; totalFrames: number;
  queue: Array<{ id: string; title: string; file: string }>;
  completedRecaps: Array<{ label: string; slotIndex: number; frameTitle: string; status: SquadPlayer["status"] }>;
}

type TerminalTurnStatus = "completed" | "cancelled" | "failed";
type BusyChatMode = LaneSettings["followUpMode"];

export const REASONING_EFFORTS: Array<{ id: ReasoningEffort; label: string }> = [
  { id: "default", label: "Default" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
];

export const SQUAD_PLAYER_COLORS = ["#2463EB", "#8B5CF6", "#10B981", "#F59E0B"] as const;

const MAX_SQUAD_PLAYERS = 4;
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const CATALOG_FAILURE_COOLDOWN_MS = 60 * 1000;
const STREAM_BATCH_INTERVAL_MS = 16;
const IDLE_BATCH_INTERVAL_MS = 120;
const BRIDGE_RETRY_INTERVAL_MS = 250;
const CHAT_HISTORY_PERSIST_DEBOUNCE_MS = 200;
const MAX_PERSISTED_DATA_URI_LENGTH = 4096;
const BUILTIN_MODEL_PREFIXES = ["antigravity/", "claude/", "codex/", "grok/", "opencode/", "pi/"];
const OPTIONAL_CARD_KEYS = [
  "app", "pattern", "summary", "thumbnailUrl", "platform", "theme", "referenceId", "filePath",
] as const;

const MUTATION_TOOL_RE = /\b(apply_changes|write|edit|crop_reference_asset|generate_asset)\b/i;
const CODEX_METADATA_WARNING_RE =
  /Model metadata for `[^`]+` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.[\r\n]*/g;
const ESC_CHAR = String.fromCharCode(0x1b);
const BEL_CHAR = String.fromCharCode(0x07);
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC_CHAR}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL_CHAR}${ESC_CHAR}]*(?:${BEL_CHAR}|${ESC_CHAR}\\\\)|.)`,
  "g",
);

const acpHarness = signal<AcpHarness>("opencode");
const agentModelId = signal<string>("opencode/default");
const reasoningEffort = signal("default");
const harnessRegistry = signal<AcpHarnessInfo[]>([]);
const dismissedContextTargetKeys = signal<ReadonlySet<string>>(new Set());
const autoApprove = signal<boolean>(true);
const autoCompactEnabled = signal<boolean>(true);
const compactingSessionByProject = signal<Record<string, boolean>>({});
const followUpMode = signal<BusyChatMode>("steer");
const turnViewByProject = signal<Record<string, { status: AcpTurnStatus; frameIds: string[] }>>({});
const catalogsByHarness = signal<Record<string, AcpHarnessCatalog>>({});
const catalogLoadingByHarness = signal<Record<string, boolean>>({});
const catalogRefreshingByHarness = signal<Record<string, boolean>>({});
const favoriteModels = signal<string[]>([]);
const lastModelsByHarness = signal<Record<string, string>>({});
const squadModeEnabled = signal(false);
const customSquadSlots = signal<SquadSlotConfig[] | null>(null);
const squadPlayersByProject = signal<Record<string, SquadPlayer[]>>({});
const pendingChatByProject = signal<Record<string, PendingChatMessage[]>>({});
const questionsByProject = signal<Record<string, { turnId: string; question: AcpQuestion } | undefined>>({});
const pendingPermissionsByProject = signal<Record<string, PendingPermissionCard[]>>({});
const racesByProject = signal<Record<string, RaceSession[]>>({});
const archivedRaceIdsByProject = signal<Record<string, string[]>>({});
const activeTurnElapsedByProject = signal<Record<string, { msgId: string; ms: number }>>({});
const streamingTextByProject = signal<Record<string, { msgId: string; text: string }>>({});
const chatSessionsByProject = signal<Record<string, ChatSession[]>>({});
const activeSessionIdByProject = signal<Record<string, string | null>>({});

const catalogUpdatedAtByHarness = new Map<string, number>();
const catalogFailedAtByHarness = new Map<string, number>();
const inFlightCatalogPolls = new Map<string, ReturnType<typeof setTimeout>>();
const runningTurns = new Map<string, RunningTurn>();
const turnTerminalListeners = new Map<string, Array<(status: AcpTurnStatus, agentLabel: string) => void>>();
const runningSquadByProject = new Map<string, RunningSquadWorker[]>();
const pendingSquadQueueByProject = new Map<string, SquadQueueState>();
const racesReadCache = new Map<string, RaceSession[]>();
const racesFingerprintByProject = new Map<string, string>();
const loadedHistory = new Set<string>();
const chatHistoryPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();

let diskCatalogHydrated = false;
let settingsGeneration = 0;
let nextPendingChatId = 0;

const isTerminalStatus = (status: AcpTurnStatus): status is TerminalTurnStatus =>
  status === "completed" || status === "cancelled" || status === "failed";

const squadColorAt = (index: number): string =>
  SQUAD_PLAYER_COLORS[index % SQUAD_PLAYER_COLORS.length] ?? SQUAD_PLAYER_COLORS[0];

const isMutationEvent = (ev: AcpTurnEvent): boolean =>
  (ev.kind === "status" && ev.toolName === "change") ||
  (ev.kind === "tool" && ev.toolStatus === "done" && MUTATION_TOOL_RE.test(`${ev.toolName ?? ""} ${ev.message}`));

function mapProjectSessions(slug: string, fn: (session: ChatSession) => ChatSession): void {
  chatSessionsByProject.update((prev) => ({ ...prev, [slug]: (prev[slug] ?? []).map(fn) }));
}

export const currentFollowUpMode = () => followUpMode();
export const activeTurnIdForProject = (slug: string): string | null => runningTurns.get(slug)?.turnId ?? null;
export const isSquadModeEnabled = () => squadModeEnabled();
export const setSquadModeEnabled = (enabled: boolean) => squadModeEnabled.set(enabled);
export const toggleSquadMode = () => squadModeEnabled.update((v) => !v);
export const activeSquadPlayers = (slug: string): SquadPlayer[] => squadPlayersByProject()[slug] ?? [];
export const hasRunningSquad = (slug: string): boolean =>
  (squadPlayersByProject()[slug] ?? []).some((p) => p.status === "running");
export const squadPlayerForFrame = (slug: string, frameId: string): SquadPlayer | null =>
  (squadPlayersByProject()[slug] ?? []).find((p) => p.frameId === frameId && p.status === "running") ?? null;

export function onAcpTurnTerminal(
  turnId: string,
  listener: (status: AcpTurnStatus, agentLabel: string) => void,
): void {
  const existing = turnTerminalListeners.get(turnId);
  if (existing) existing.push(listener);
  else turnTerminalListeners.set(turnId, [listener]);
}

export const isAgentBusy = (slug: string): boolean => {
  if (hasRunningSquad(slug)) return true;
  const status = activeAcpTurnStatus(slug);
  return status === "running" || status === "waitingPermission" || status === "waitingAnswer" || status === "queued";
};

export const queuedChatMessages = (slug: string) => {
  const chatId = activeChatSessionId(slug);
  return pendingChatByProject()[slug]?.filter((message) => message.chatId === chatId) ?? [];
};

export function removeQueuedChatMessage(slug: string, id: number): void {
  pendingChatByProject.update((map) => ({
    ...map,
    [slug]: (map[slug] ?? []).filter((message) => message.id !== id),
  }));
}

export const pendingQuestionForProject = (slug: string) => questionsByProject()[slug]?.question;

export function runningTurnDurationMs(slug: string, msgId: string, fallback = 0): number {
  const active = activeTurnElapsedByProject()[slug];
  return active && active.msgId === msgId ? active.ms : fallback;
}

export function streamingAssistantText(slug: string, msgId: string): string {
  const active = streamingTextByProject()[slug];
  return active && active.msgId === msgId ? active.text : "";
}

function clearStreamingText(slug: string): void {
  streamingTextByProject.update((prev) => {
    if (!(slug in prev)) return prev;
    const next = { ...prev };
    delete next[slug];
    return next;
  });
}

function withLiveTurnText(slug: string, sessions: ChatSession[]): ChatSession[] {
  const turn = runningTurns.get(slug);
  if (!turn || !turn.liveText) return sessions;
  return sessions.map((session) =>
    session.id !== turn.chatId
      ? session
      : {
          ...session,
          messages: session.messages.map((msg) =>
            msg.id === turn.assistantMsgId ? { ...msg, content: msg.content + turn.liveText } : msg,
          ),
        },
  );
}

function sanitizeCardForDisk(card: McpSearchCard): McpSearchCard {
  const thumb = card.thumbnailUrl;
  if (thumb && thumb.startsWith("data:") && thumb.length > MAX_PERSISTED_DATA_URI_LENGTH) {
    const { thumbnailUrl: _stripped, ...rest } = card;
    return rest;
  }
  return card;
}

function sanitizeSessionsForDisk(sessions: ChatSession[]): ChatSession[] {
  let sessionsChanged = false;
  const nextSessions = sessions.map((session) => {
    let msgsChanged = false;
    const nextMessages = session.messages.map((message) => {
      const cards = message.mcpCards;
      if (!cards || cards.length === 0) return message;
      const nextCards = cards.map(sanitizeCardForDisk);
      if (nextCards.every((c, idx) => c === cards[idx])) return message;
      msgsChanged = true;
      return { ...message, mcpCards: nextCards };
    });
    if (!msgsChanged) return session;
    sessionsChanged = true;
    return { ...session, messages: nextMessages };
  });
  return sessionsChanged ? nextSessions : sessions;
}

function flushPersistChatHistory(slug: string): void {
  const pendingTimer = chatHistoryPersistTimers.get(slug);
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer);
    chatHistoryPersistTimers.delete(slug);
  }
  if (!loadedHistory.has(slug)) return;
  try {
    nativeSaveChatHistory(slug, {
      sessions: sanitizeSessionsForDisk(withLiveTurnText(slug, chatSessionsByProject()[slug] ?? [])),
      activeSessionId: activeChatSessionId(slug),
    });
  } catch (err) {
    console.warn(`Could not save chat history for ${slug}`, err);
  }
}

export function loadChatHistory(slug: string): void {
  if (loadedHistory.has(slug)) return;
  try {
    const history = nativeLoadChatHistory(slug);
    if (!history) {
      loadedHistory.add(slug);
      return;
    }
    const sessions: ChatSession[] = history.sessions.map((session) => ({
      ...session,
      messages: filterRedundantSystemErrors(
        session.messages.map((message) =>
          message.turnStatus === "running"
            ? finishAssistantMessage(message, "failed", message.stepDurationMs ?? 0)
            : message,
        ),
      ),
    }));
    const activeSession = sessions.find((s) => s.id === history.activeSessionId) ?? sessions[0] ?? null;
    batch(() => {
      chatSessionsByProject.update((prev) => ({ ...prev, [slug]: sessions }));
      activeSessionIdByProject.update((prev) => ({ ...prev, [slug]: activeSession?.id ?? null }));
    });
    loadedHistory.add(slug);
    if (slug === activeProjectSlug() && activeSession) restoreSessionAgent(slug, activeSession);
  } catch (err) {
    console.warn(`Could not load chat history for ${slug}`, err);
  }
}

function persistChatHistory(slug: string, immediate = false): void {
  if (!loadedHistory.has(slug)) return;
  if (immediate) {
    flushPersistChatHistory(slug);
    return;
  }
  const existing = chatHistoryPersistTimers.get(slug);
  if (existing !== undefined) clearTimeout(existing);
  chatHistoryPersistTimers.set(
    slug,
    setTimeout(() => {
      chatHistoryPersistTimers.delete(slug);
      flushPersistChatHistory(slug);
    }, CHAT_HISTORY_PERSIST_DEBOUNCE_MS),
  );
}

function ensureActiveSession(slug: string): ChatSession {
  const existing = chatSessionsByProject()[slug] ?? [];
  const activeId = activeSessionIdByProject()[slug];
  return existing.find((session) => session.id === activeId) ?? existing[0] ?? createNewChatSession(slug);
}

export const agentHarnesses = () => harnessRegistry();
export const isHarnessEnabled = (harness: Pick<AcpHarnessInfo, "enabled">): boolean => harness.enabled !== false;
export const isHarnessSelectable = (
  harness: Pick<AcpHarnessInfo, "enabled" | "available" | "custom">,
): boolean => isHarnessEnabled(harness) && (Boolean(harness.custom) || harness.available);
export const pickerHarnesses = (): AcpHarnessInfo[] => harnessRegistry().filter(isHarnessSelectable);

export function harnessIconId(harnessId: string): string {
  const raw = agentHarnesses().find((harness) => harness.id === harnessId)?.icon || harnessId;
  const key = raw.trim().toLowerCase();
  return key === "grok" || key === "grok-build" || key === "xai" ? "grok" : raw;
}

export function formatCustomHarnessBadge(label: string, icon?: string | null): string {
  const trimmed = label.trim();
  if (!trimmed) return "CU";
  const words = trimmed.split(/[\s_-]+/).filter(Boolean);
  const iconKey = (icon ?? "").trim().toLowerCase();
  const filtered = words.length > 1 && iconKey && words[0]?.toLowerCase() === iconKey ? words.slice(1) : words;
  if (filtered.length >= 2) return `${filtered[0]?.[0] ?? ""}${filtered[1]?.[0] ?? ""}`.toUpperCase();
  return (filtered[0] ?? trimmed).slice(0, 2).toUpperCase();
}

export function customHarnessBadge(harnessId: string): string | null {
  const entry = harnessRegistry().find((harness) => harness.id === harnessId);
  return entry?.custom ? formatCustomHarnessBadge(entry.label, entry.icon) : null;
}

export const agentHarnessLabel = (id: AcpHarness): string =>
  harnessRegistry().find((harness) => harness.id === id)?.label ?? id;
const defaultModelId = (harness: AcpHarness) => `${harness}/default`;
export const modelForAcp = (harness: AcpHarness, id: string): string | null =>
  id === defaultModelId(harness) ? null : id;
export const agentModelKey = (model: AgentModelOption) => `${model.harness}:${model.id}`;
export const favoriteModelKeys = () => favoriteModels();
export const isFavoriteModelKey = (key: string): boolean => favoriteModels().includes(key);
export const isFavoriteModel = (model: AgentModelOption): boolean => isFavoriteModelKey(agentModelKey(model));

export function toggleFavoriteModel(model: AgentModelOption): void {
  const key = agentModelKey(model);
  favoriteModels.update((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  try {
    const persisted = nativeToggleFavoriteModel(key);
    if (Array.isArray(persisted)) favoriteModels.set(persisted);
  } catch (err) {
    console.warn("Could not persist favorite model", err);
  }
}

export function hydrateCatalogCache(): void {
  if (diskCatalogHydrated) return;
  diskCatalogHydrated = true;
  try {
    const entries = nativeAcpReadCatalogCache();
    if (!Array.isArray(entries) || entries.length === 0) return;
    const loaded: Record<string, AcpHarnessCatalog> = {};
    for (const entry of entries) {
      if (entry?.catalog?.live && entry.catalog.models.length > 0) {
        loaded[entry.harness] = entry.catalog;
        catalogUpdatedAtByHarness.set(entry.harness, entry.updatedAt);
      }
    }
    if (Object.keys(loaded).length > 0) {
      catalogsByHarness.update((prev) => ({ ...loaded, ...prev }));
    }
  } catch {
  }
}

let lastDiskSettingsSignature: string | null = null;
let lastCustomHarnessSpecs = new Map<string, string>();

function buildCustomHarnessSpecs(settings: LaneSettings): Map<string, string> {
  const specs = new Map<string, string>();
  for (const entry of settings.customHarnesses ?? []) {
    specs.set(
      entry.id,
      JSON.stringify({
        label: entry.label,
        command: entry.command,
        args: entry.args ?? [],
        env: entry.env ?? {},
        injectMcp: entry.injectMcp !== false,
        enabled: entry.enabled !== false,
        defaultModel: entry.defaultModel ?? null,
        icon: entry.icon ?? null,
        modelPrefix: entry.modelPrefix ?? null,
      }),
    );
  }
  return specs;
}

function agentSettingsSignature(settings: LaneSettings): string {
  return JSON.stringify({
    disabledHarnesses: settings.disabledHarnesses ?? [],
    customHarnesses: settings.customHarnesses ?? [],
    defaultHarness: settings.defaultHarness ?? "",
    defaultModel: settings.defaultModel ?? "",
    defaultReasoningEffort: settings.defaultReasoningEffort ?? "",
    autoApprove: Boolean(settings.autoApprove),
    autoCompact: settings.autoCompact !== false,
    followUpMode: settings.followUpMode ?? "steer",
    favoriteModels: settings.favoriteModels ?? [],
  });
}

export interface AgentSettingsSyncDeps {
  getSettings?: () => LaneSettings;
  listHarnesses?: () => AcpHarnessInfo[];
}

function diffCustomHarnessSpecs(
  previous: Map<string, string>,
  next: Map<string, string>,
): Set<string> {
  const changed = new Set<string>();
  for (const [id, spec] of previous.entries()) {
    if (next.get(id) !== spec) changed.add(id);
  }
  for (const id of next.keys()) {
    if (!previous.has(id)) changed.add(id);
  }
  return changed;
}

function evictChangedCustomCatalogs(changedIds: Set<string>): void {
  if (changedIds.size === 0) return;
  catalogsByHarness.update((prev) => {
    const next = { ...prev };
    for (const id of changedIds) {
      delete next[id];
      catalogUpdatedAtByHarness.delete(id);
      catalogFailedAtByHarness.delete(id);
      clearCatalogPoll(id);
    }
    return next;
  });
}

function pickSelectedHarness(
  registry: AcpHarnessInfo[],
  selectable: AcpHarnessInfo[],
  defaultHarness: string,
  preferred?: AcpHarnessInfo,
): AcpHarnessInfo | undefined {
  return (
    preferred ??
    selectable.find((e) => e.id === defaultHarness) ??
    selectable.find((e) => e.available) ??
    selectable[0] ??
    registry.find((e) => e.id === defaultHarness) ??
    registry.find((e) => e.available) ??
    registry[0]
  );
}

function mergeSavedModels(
  settings: LaneSettings,
  base: Record<string, string> = {},
): Record<string, string> {
  const saved = settings.lastModelsByHarness;
  return saved && typeof saved === "object" ? { ...base, ...saved } : { ...base };
}

export function syncAgentSettingsFromDisk(deps?: AgentSettingsSyncDeps): boolean {
  try {
    const readSettings = deps?.getSettings ?? nativeGetSettings;
    const readHarnesses = deps?.listHarnesses ?? nativeAcpListHarnesses;
    const settings = readSettings();
    const nextSignature = agentSettingsSignature(settings);
    if (lastDiskSettingsSignature !== null && nextSignature === lastDiskSettingsSignature) {
      return false;
    }

    const nextSpecs = buildCustomHarnessSpecs(settings);
    const changedCustomIds = diffCustomHarnessSpecs(lastCustomHarnessSpecs, nextSpecs);
    const registry = buildHarnessRegistry(readHarnesses(), settings);
    const selectable = registry.filter(isHarnessSelectable);
    const currentStillSelectable = selectable.some((entry) => entry.id === untracked(acpHarness));
    const savedByHarness = mergeSavedModels(settings, untracked(lastModelsByHarness));
    const fallback = currentStillSelectable
      ? undefined
      : pickSelectedHarness(registry, selectable, settings.defaultHarness);

    lastDiskSettingsSignature = nextSignature;
    lastCustomHarnessSpecs = nextSpecs;

    batch(() => {
      harnessRegistry.set(registry);
      evictChangedCustomCatalogs(changedCustomIds);
      favoriteModels.set(Array.isArray(settings.favoriteModels) ? settings.favoriteModels : []);
      lastModelsByHarness.set(savedByHarness);
      autoApprove.set(settings.autoApprove);
      autoCompactEnabled.set(settings.autoCompact !== false);
      followUpMode.set(settings.followUpMode ?? "steer");
      if (fallback) {
        acpHarness.set(fallback.id);
        agentModelId.set(resolveInitialModel(fallback, undefined, fallback.id, settings, savedByHarness));
        reasoningEffort.set(settings.defaultReasoningEffort || "default");
      }
    });
    if (changedCustomIds.size > 0) {
      diskCatalogHydrated = false;
      hydrateCatalogCache();
    }
    return true;
  } catch (err) {
    console.warn("Could not sync external agent settings", err);
    return false;
  }
}

export function refreshAgentHarnesses(): AcpHarnessInfo[] {
  try {
    syncAgentSettingsFromDisk();
    const settings = nativeGetSettings();
    const registry = buildHarnessRegistry(nativeAcpListHarnesses(), settings);
    harnessRegistry.set(registry);
    return registry;
  } catch (err) {
    console.warn("Could not refresh agents", err);
    return harnessRegistry();
  }
}

function buildHarnessRegistry(raw: AcpHarnessInfo[], settings: LaneSettings): AcpHarnessInfo[] {
  const disabledSet = new Set(settings.disabledHarnesses ?? []);
  const customEnabled = new Map(
    (settings.customHarnesses ?? []).map((entry) => [entry.id, entry.enabled !== false]),
  );
  return raw.map((entry) => {
    const enabledFromCustom = entry.custom
      ? (customEnabled.get(entry.id) ?? entry.enabled !== false)
      : entry.enabled !== false;
    return { ...entry, enabled: enabledFromCustom && !disabledSet.has(entry.id) };
  });
}

function resolveInitialModel(
  selected: AcpHarnessInfo | undefined,
  lastSelectable: AcpHarnessInfo | undefined,
  nextHarness: AcpHarness,
  settings: LaneSettings,
  savedByHarness: Record<string, string>,
): string {
  const remembered = (savedByHarness[nextHarness] ?? "").trim();
  const fallback = remembered || selected?.defaultModel || defaultModelId(nextHarness);
  if (lastSelectable) return (settings.lastChatModel ?? "").trim() || fallback;
  if (selected?.id === settings.defaultHarness && settings.defaultModel.trim()) {
    return settings.defaultModel.trim();
  }
  return fallback;
}

export function applyAgentSettings(next?: LaneSettings, deps?: AgentSettingsSyncDeps): void {
  try {
    const readSettings = deps?.getSettings ?? nativeGetSettings;
    const readHarnesses = deps?.listHarnesses ?? nativeAcpListHarnesses;
    const settings = next ?? readSettings();
    // Snapshot what disk currently reports so syncAgentSettingsFromDisk only triggers
    // when settings.json actually changes externally after this point.
    const diskSnapshot = next ? readSettings() : settings;
    lastDiskSettingsSignature = agentSettingsSignature(diskSnapshot);
    lastCustomHarnessSpecs = buildCustomHarnessSpecs(settings);
    const registry = buildHarnessRegistry(readHarnesses(), settings);
    harnessRegistry.set(registry);
    const selectable = registry.filter(isHarnessSelectable);
    const savedByHarness = mergeSavedModels(settings);
    const lastHarnessId = (settings.lastChatHarness ?? "").trim();
    const lastSelectable = lastHarnessId ? selectable.find((e) => e.id === lastHarnessId) : undefined;
    const selected = pickSelectedHarness(registry, selectable, settings.defaultHarness, lastSelectable);

    settingsGeneration += 1;
    clearAllCatalogPolls();
    const nextHarness = selected?.id ?? "opencode";
    const nextModel = resolveInitialModel(selected, lastSelectable, nextHarness, settings, savedByHarness);
    const lastEffort = (settings.lastChatReasoningEffort ?? "").trim();
    const nextEffort = lastSelectable && lastEffort ? lastEffort : (settings.defaultReasoningEffort || "default");

    batch(() => {
      if (next) {
        catalogsByHarness.set({});
        catalogUpdatedAtByHarness.clear();
        catalogFailedAtByHarness.clear();
        diskCatalogHydrated = false;
      }
      catalogLoadingByHarness.set({});
      catalogRefreshingByHarness.set({});
      favoriteModels.set(Array.isArray(settings.favoriteModels) ? settings.favoriteModels : []);
      lastModelsByHarness.set(savedByHarness);
      acpHarness.set(nextHarness);
      agentModelId.set(nextModel);
      reasoningEffort.set(nextEffort);
      autoApprove.set(settings.autoApprove);
      autoCompactEnabled.set(settings.autoCompact !== false);
      followUpMode.set(settings.followUpMode ?? "steer");
    });
    hydrateCatalogCache();
  } catch (err) {
    console.warn("Could not load agent settings", err);
  }
}

const PROVIDER_BY_HARNESS: Record<string, string> = {
  antigravity: "Google", claude: "Anthropic", codex: "OpenAI", grok: "xAI",
};
const providerForHarness = (harness: AcpHarness): string =>
  PROVIDER_BY_HARNESS[harness] ?? agentHarnessLabel(harness);

const EFFORT_ALIASES: Record<string, ReasoningEffort> = {
  low: "low", minimal: "low", medium: "medium", med: "medium", high: "high",
  max: "max", xhigh: "max", extra: "max", "extra high": "max",
};
const normalizeEffort = (raw: string): ReasoningEffort => EFFORT_ALIASES[raw.trim().toLowerCase()] ?? "default";

const currentCatalog = (harness: AcpHarness) => catalogsByHarness()[harness];
export const isCatalogLoading = (harness: AcpHarness): boolean => Boolean(catalogLoadingByHarness()[harness]);
export const isCatalogRefreshing = (harness?: AcpHarness | null): boolean => {
  const map = catalogRefreshingByHarness();
  return harness ? Boolean(map[harness]) : Object.values(map).some(Boolean);
};

function clearCatalogPoll(harness: AcpHarness): void {
  const existing = inFlightCatalogPolls.get(harness);
  if (existing !== undefined) {
    clearTimeout(existing);
    inFlightCatalogPolls.delete(harness);
  }
}

function clearAllCatalogPolls(): void {
  for (const timer of inFlightCatalogPolls.values()) clearTimeout(timer);
  inFlightCatalogPolls.clear();
}

const setCatalogLoading = (harness: AcpHarness, loading: boolean) =>
  catalogLoadingByHarness.update((entries) => ({ ...entries, [harness]: loading }));
const setCatalogRefreshing = (harness: AcpHarness, refreshing: boolean) =>
  catalogRefreshingByHarness.update((entries) => ({ ...entries, [harness]: refreshing }));
const setCatalogIdle = (harness: AcpHarness) => { setCatalogLoading(harness, false); setCatalogRefreshing(harness, false); };

function publishLiveCatalog(harness: AcpHarness, catalog: AcpHarnessCatalog, updatedAt: number): void {
  catalogFailedAtByHarness.delete(harness);
  catalogUpdatedAtByHarness.set(harness, updatedAt);
  catalogsByHarness.update((entries) => ({ ...entries, [harness]: catalog }));
  setCatalogIdle(harness);
}

function scheduleCatalogPoll(
  slug: string, harness: AcpHarness, generation: number, previousUpdatedAt: number, attempt: number,
): void {
  clearCatalogPoll(harness);
  if (attempt >= 20) {
    if (!catalogsByHarness()[harness]?.live) catalogFailedAtByHarness.set(harness, Date.now());
    setCatalogIdle(harness);
    return;
  }
  const timer = setTimeout(() => {
    if (inFlightCatalogPolls.get(harness) === timer) inFlightCatalogPolls.delete(harness);
    if (generation !== settingsGeneration) return;
    try {
      const diskMatch = nativeAcpReadCatalogCache().find((e) => e.harness === harness);
      if (diskMatch && diskMatch.updatedAt > previousUpdatedAt && diskMatch.catalog.live) {
        publishLiveCatalog(harness, diskMatch.catalog, diskMatch.updatedAt);
        return;
      }
      const catalog = nativeAcpProbeHarness(slug, harness);
      if (catalog.live && (!catalogsByHarness()[harness]?.live || previousUpdatedAt === 0)) {
        publishLiveCatalog(harness, catalog, Date.now());
        return;
      }
    } catch {}
    scheduleCatalogPoll(slug, harness, generation, previousUpdatedAt, attempt + 1);
  }, 250);
  inFlightCatalogPolls.set(harness, timer);
}

function shouldSkipCatalogDiscovery(
  harness: AcpHarness, existing: AcpHarnessCatalog | undefined, prevUpdatedAt: number, forceRefresh: boolean,
): boolean {
  if (forceRefresh) return false;
  if (inFlightCatalogPolls.has(harness)) return true;
  const now = Date.now();
  if (existing?.live && now - prevUpdatedAt < CATALOG_TTL_MS) return true;
  const lastFailedAt = catalogFailedAtByHarness.get(harness) ?? 0;
  return lastFailedAt > 0 && now - lastFailedAt < CATALOG_FAILURE_COOLDOWN_MS;
}

export function discoverHarnessModels(slug: string, harness: AcpHarness, retryCount = 0, forceRefresh = false): void {
  if (!agentHarnesses().some((entry) => entry.id === harness && entry.available)) return;
  hydrateCatalogCache();
  const existing = catalogsByHarness()[harness];
  const prevUpdatedAt = catalogUpdatedAtByHarness.get(harness) ?? 0;
  if (shouldSkipCatalogDiscovery(harness, existing, prevUpdatedAt, forceRefresh)) return;
  if (forceRefresh) { clearCatalogPoll(harness); catalogFailedAtByHarness.delete(harness); }

  const generation = settingsGeneration;
  if (!(existing?.live && existing.models.length > 0)) setCatalogLoading(harness, true);
  if (forceRefresh) setCatalogRefreshing(harness, true);

  try {
    const catalog = forceRefresh ? nativeAcpRefreshHarness(slug, harness) : nativeAcpProbeHarness(slug, harness);
    if (catalog.live && catalog.models.length > 0) {
      catalogFailedAtByHarness.delete(harness);
      catalogsByHarness.update((entries) => ({ ...entries, [harness]: catalog }));
      if (!forceRefresh) {
        clearCatalogPoll(harness);
        if (!prevUpdatedAt) catalogUpdatedAtByHarness.set(harness, Date.now());
        setCatalogLoading(harness, false);
        return;
      }
    }
    if (forceRefresh || !catalog.live) scheduleCatalogPoll(slug, harness, generation, prevUpdatedAt, retryCount);
    else { clearCatalogPoll(harness); setCatalogLoading(harness, false); }
  } catch (err) {
    console.warn(`Could not discover models for ${harness}`, err);
    clearCatalogPoll(harness);
    catalogFailedAtByHarness.set(harness, Date.now());
    setCatalogIdle(harness);
  }
}

export function prewarmHarnessCatalogs(slug: string): void {
  hydrateCatalogCache();
  for (const h of pickerHarnesses()) if (h.available) discoverHarnessModels(slug, h.id);
}

export function refreshHarnessModels(slug: string, harness?: AcpHarness | null): void {
  if (harness) { discoverHarnessModels(slug, harness, 0, true); return; }
  for (const h of agentHarnesses()) if (h.available) discoverHarnessModels(slug, h.id, 0, true);
}

export function favoriteAgentModels(): AgentModelOption[] {
  const keys = favoriteModels();
  if (keys.length === 0) return [];
  const visible = pickerHarnesses();
  const availableIds = new Set(visible.map((h) => h.id));
  const byKey = new Map<string, AgentModelOption>();
  for (const h of visible) {
    for (const m of modelsForHarness(h.id)) byKey.set(agentModelKey(m), m);
  }
  const out: AgentModelOption[] = [];
  for (const key of keys) {
    const existing = byKey.get(key);
    if (existing) {
      out.push(existing);
      continue;
    }
    const sep = key.indexOf(":");
    if (sep <= 0) continue;
    const harness = key.slice(0, sep);
    const modelId = key.slice(sep + 1);
    if (availableIds.has(harness) && modelId) {
      out.push({ id: modelId, label: modelId, harness, provider: providerForHarness(harness) });
    }
  }
  return out;
}

export function modelsForHarness(harness: AcpHarness): AgentModelOption[] {
  const profile = harnessRegistry().find((entry) => entry.id === harness);
  const provider = providerForHarness(harness);
  const models = currentCatalog(harness)?.models ?? [];
  const options = models.map((choice) => ({ id: choice.value, label: choice.name, harness, provider }));
  if (options.length > 0) {
    const defaultId = profile?.defaultModel || currentCatalog(harness)?.currentModel;
    const preferred = defaultId ? options.find((o) => o.id === defaultId) : undefined;
    return preferred ? [preferred, ...options.filter((o) => o.id !== preferred.id)] : options;
  }
  const defaultId = profile?.defaultModel || defaultModelId(harness);
  return [{ id: defaultId, label: profile?.defaultModel || `${profile?.label ?? harness} Default`, harness, provider }];
}

export const allDiscoveredModels = (): AgentModelOption[] =>
  pickerHarnesses().flatMap((harness) => modelsForHarness(harness.id));

export function effortsForHarness(h: AcpHarness): Array<{ id: string; label: string }> {
  const catalog = currentCatalog(h);
  if (!catalog?.live || catalog.efforts.length === 0) return REASONING_EFFORTS;
  const options = catalog.efforts.map((choice) => ({
    id: choice.value,
    label: REASONING_EFFORTS.find((effort) => effort.id === choice.value)?.label ?? choice.name,
  }));
  if (!options.some((choice) => choice.id === "default")) options.unshift(REASONING_EFFORTS[0]);
  return options;
}

function isStaleCrossHarnessModelId(id: string, harness: AcpHarness): boolean {
  const lower = id.trim().toLowerCase();
  return BUILTIN_MODEL_PREFIXES.some(
    (prefix) => lower.startsWith(prefix) && !prefix.startsWith(`${harness.toLowerCase()}/`),
  );
}

export const activeAcpHarness = () => acpHarness();
export const activeReasoningEffort = () => reasoningEffort();

export const activeAgentModel = (): AgentModelOption => {
  const harness = acpHarness();
  const id = agentModelId();
  const options = modelsForHarness(harness);
  const matched = options.find((model) => model.id === id);
  if (matched) return matched;
  if (
    options.length > 0 &&
    (id === defaultModelId(harness) || Boolean(currentCatalog(harness)?.live) || isStaleCrossHarnessModelId(id, harness))
  ) {
    const current = currentCatalog(harness)?.currentModel;
    return (current ? options.find((model) => model.id === current) : undefined) ?? options[0];
  }
  return { id, label: id, harness, provider: providerForHarness(harness) };
};

export function resolveCompactAgentLabel(harness: AcpHarness, modelOrLabel?: string | null): string {
  const harnessName = agentHarnessLabel(harness);
  const compact = formatCompactModelName(modelOrLabel, {
    harnessLabel: harnessName,
    catalogModels: modelsForHarness(harness),
  });
  return compact === "Default" ? harnessName : compact;
}

export const activeAgentModelLabel = (): string => {
  const harness = acpHarness();
  const model = activeAgentModel();
  return resolveCompactAgentLabel(harness, model.label || model.id);
};

function selectedChatAgent(): ChatAgent {
  const model = activeAgentModel();
  return { harness: model.harness, modelId: model.id, label: model.label };
}

function chatAgentSelection(): ChatAgentSelection {
  const agent = selectedChatAgent();
  return { agent, model: modelForAcp(agent.harness, agentModelId()), effort: reasoningEffort() };
}

const sameChatAgent = (a: ChatAgent, b: ChatAgent): boolean => a.harness === b.harness && a.modelId === b.modelId;
const previousChatAgent = (messages: ChatMessage[]): ChatAgent | undefined =>
  messages.findLast((message) => message.agent)?.agent;

export function pendingChatHandoff(slug: string): ChatHandoff | undefined {
  const from = previousChatAgent(chatForProject(slug));
  const to = selectedChatAgent();
  return from && !sameChatAgent(from, to) ? { from, to } : undefined;
}

function sliceMessagesAfterCompaction(
  messages: readonly ChatMessage[],
  compactedUpToMessageId?: string,
): readonly ChatMessage[] {
  if (!compactedUpToMessageId) return messages;
  const idx = messages.findIndex((m) => m.id === compactedUpToMessageId);
  return idx >= 0 ? messages.slice(idx + 1) : messages;
}

function recentChatTranscript(
  messages: readonly ChatMessage[],
  compactedUpToMessageId?: string,
): string | null {
  const relevant = sliceMessagesAfterCompaction(messages, compactedUpToMessageId);
  const entries: Array<{ role: "user" | "assistant"; content: string }> = [];
  let remaining = 8_000;
  for (let index = relevant.length - 1; index >= 0 && entries.length < 12 && remaining > 0; index--) {
    const msg = relevant[index];
    if (!msg || msg.role === "system" || msg.guidance === "unconfirmed" || !msg.content.trim()) continue;
    const excerpt = msg.content.trim().slice(0, Math.min(remaining, 2_000));
    entries.push({ role: msg.role, content: excerpt });
    remaining -= excerpt.length;
  }
  return entries.length > 0 ? JSON.stringify(entries.reverse()) : null;
}

function persistChatSelection(harness: AcpHarness, modelId: string, effort: string): void {
  const cleanModel = modelId.trim();
  if (cleanModel && cleanModel !== defaultModelId(harness)) {
    lastModelsByHarness.update((prev) => (prev[harness] === cleanModel ? prev : { ...prev, [harness]: cleanModel }));
  }
  try {
    nativeSetLastChatSelection(harness, cleanModel, effort);
  } catch (err) {
    console.warn("Could not persist last chat model selection", err);
  }
}

function updateSessionAgent(slug: string, sessionId: string | null, agent: ChatAgent, effort: string): void {
  if (!sessionId) return;
  const list = chatSessionsByProject()[slug];
  if (!list) return;
  let changed = false;
  const next = list.map((session) => {
    if (session.id !== sessionId) return session;
    if (
      session.agent &&
      sameChatAgent(session.agent, agent) &&
      session.agent.label === agent.label &&
      session.reasoningEffort === effort
    ) {
      return session;
    }
    changed = true;
    return { ...session, agent, reasoningEffort: effort };
  });
  if (changed) {
    chatSessionsByProject.update((prev) => ({ ...prev, [slug]: next }));
    persistChatHistory(slug);
  }
}

function restoreSessionAgent(slug: string, session: ChatSession | undefined): void {
  if (!session) return;
  const remembered = session.agent ?? previousChatAgent(session.messages);
  if (!remembered) return;
  const targetHarness: AcpHarness = remembered.harness;
  const targetEffort =
    session.reasoningEffort ?? (acpHarness() !== targetHarness ? "default" : reasoningEffort());
  batch(() => {
    acpHarness.set(targetHarness);
    agentModelId.set(remembered.modelId);
    reasoningEffort.set(targetEffort);
  });
  discoverHarnessModels(slug, targetHarness);
}

export function syncActiveChatSessionAgent(slug: string): void {
  const sessions = chatSessionsByProject()[slug] ?? [];
  const activeId = activeSessionIdByProject()[slug];
  restoreSessionAgent(slug, sessions.find((s) => s.id === activeId) ?? sessions[0]);
}

export const setActiveReasoningEffort = (effort: string): void => {
  reasoningEffort.set(effort);
  const slug = activeProjectSlug();
  if (slug) updateSessionAgent(slug, activeChatSessionId(slug), selectedChatAgent(), effort);
  persistChatSelection(acpHarness(), agentModelId(), effort);
};

export const reasoningEffortLabel = (effort: string): string =>
  effortsForHarness(acpHarness()).find((choice) => choice.id === effort)?.label ?? effort;

export const activeAgentCanvasActivity = (slug: string): AgentCanvasActivity | null => {
  if (!isAgentBusy(slug)) return null;
  const steps = chatForProject(slug).findLast((m) => m.role === "assistant")?.activity ?? [];
  const step = steps.findLast((s) => s.status === "running") ?? steps.at(-1);
  return step ? classifyCanvasActivity(step.label, step.meta, step.kind) : { phase: "thinking", action: "Thinking" };
};

export const activeWorkingFrameIds = (slug: string): string[] => {
  const base = turnViewByProject()[slug]?.frameIds ?? [];
  const squad = (squadPlayersByProject()[slug] ?? []).filter((p) => p.status === "running").map((p) => p.frameId);
  return squad.length === 0 ? base : Array.from(new Set([...base, ...squad]));
};

function setTurnView(slug: string, status: AcpTurnStatus, frameIds = activeWorkingFrameIds(slug)): void {
  turnViewByProject.update((prev) => ({ ...prev, [slug]: { status, frameIds } }));
}

function focusWorkingFrame(slug: string, frameId: string): void {
  const previous = turnViewByProject()[slug]?.frameIds ?? [];
  if (previous.length === 1 && previous[0] === frameId) return;
  for (const prevId of previous) {
    if (prevId !== frameId && !squadPlayerForFrame(slug, prevId)) {
      finishAgentFrameWork(slug, prevId);
    }
  }
  snapshotAgentBeforeLayers(slug, frameId, layersForFrame(slug, frameId));
  setTurnView(slug, activeAcpTurnStatus(slug), [frameId]);
}

function buildPickedElementTarget(
  picked: PickedElement,
  frame: { width: number; height: number },
  attribution?: TargetAttribution,
): AgentElementTarget | null {
  if (!picked.rect || picked.rect.width < 16 || picked.rect.height < 12) return null;
  return {
    id: `build:${picked.selector}`,
    selector: picked.selector,
    tag: picked.tagName.toLowerCase(),
    label: formatSelectorLabel(picked.selector, picked.tagName, picked.text),
    rect: {
      x: Math.max(0, Math.round(picked.rect.x)),
      y: Math.max(0, Math.round(picked.rect.y)),
      width: Math.min(Math.round(picked.rect.width), frame.width),
      height: Math.min(Math.round(picked.rect.height), frame.height),
    },
    state: "building",
    ...(attribution?.agentId ? { agentId: attribution.agentId } : {}),
    ...(attribution?.agentLabel ? { agentLabel: attribution.agentLabel } : {}),
    ...(attribution?.agentColor ? { agentColor: attribution.agentColor } : {}),
    ...(attribution?.agentHarness ? { agentHarness: attribution.agentHarness } : {}),
    updatedAt: Date.now(),
  };
}

function primeAgentTargetsFromText(
  slug: string,
  frameId: string,
  textHint: string,
  attribution?: TargetAttribution,
  includePicked = false,
): void {
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame) return;
  const layers = layersForFrame(slug, frameId);
  const clues = extractSelectorClues(textHint);
  const picked = includePicked && activeFrameId() === frameId ? currentPickedElement() : null;
  if (picked?.selector) clues.unshift({ kind: "selector", value: picked.selector });
  let matched = matchLayersForClues(layers, clues, frame.width, frame.height, 3, attribution);
  if (matched.length === 0 && picked) {
    const pickedTarget = buildPickedElementTarget(picked, frame, attribution);
    if (pickedTarget) matched = [pickedTarget];
  }
  if (matched.length > 0) setAgentBuildingTargets(slug, frameId, matched);
}

export function handleAgentFrameLayersUpdated(
  slug: string,
  frameId: string,
  nextLayers: ReadonlyArray<LayerNode>,
): void {
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame) return;
  const player = squadPlayerForFrame(slug, frameId);
  const attribution: TargetAttribution = player
    ? { agentId: player.id, agentLabel: player.label, agentColor: player.color, agentHarness: player.harness }
    : { agentId: "primary-agent", agentLabel: activeAgentModelLabel(), agentHarness: activeAcpHarness() };
  reconcileAgentLayerDiff(
    slug,
    frameId,
    nextLayers,
    frame.width,
    frame.height,
    activeWorkingFrameIds(slug).includes(frameId),
    attribution,
  );
}

export const dismissChatContextTarget = (targetKey: string): void =>
  dismissedContextTargetKeys.update((prev) => (prev.has(targetKey) ? prev : new Set([...prev, targetKey])));
export const dismissChatContextTargets = (targetKeys: readonly string[]): void =>
  dismissedContextTargetKeys.update((prev) => {
    const next = new Set(prev);
    for (const k of targetKeys) next.add(k);
    return next.size === prev.size ? prev : next;
  });
export const clearDismissedChatContext = (): void =>
  dismissedContextTargetKeys.update((prev) => (prev.size === 0 ? prev : new Set()));
export const isChatContextDismissed = (targetKey: string | null): boolean =>
  targetKey !== null && dismissedContextTargetKeys().has(targetKey);

export function resolveSelectionContext(
  frameId: string | null,
  frameTitle: string | null,
  picked: PickedElement | null,
): SelectionContextChip | null {
  if (picked) {
    const base = formatSelectorLabel(picked.selector, picked.tagName, picked.text);
    const frameLabel = frameTitle || frameId || undefined;
    return {
      kind: "element",
      targetKey: `element:${frameId ?? ""}:${picked.selector}`,
      label: frameLabel ? `${base} · ${frameLabel}` : base,
      shortLabel: base,
      mentionToken: `@element:${picked.selector}`,
      frameId: frameId ?? undefined,
      frameTitle: frameLabel,
    };
  }
  if (frameId) {
    const title = frameTitle || frameId;
    return {
      kind: "frame",
      targetKey: `frame:${frameId}`,
      label: title,
      shortLabel: title,
      mentionToken: `@frame:${frameId}`,
      frameId,
      frameTitle: title,
    };
  }
  return null;
}

export function prependSelectionContext(prompt: string, ctx: SelectionContextChip | null): string {
  return prependSelectionContexts(prompt, ctx ? [ctx] : []);
}

export function prependSelectionContexts(prompt: string, chips: SelectionContextChip[]): string {
  const trimmed = prompt.trim();
  if (!trimmed || chips.length === 0) return trimmed;
  const toPrepend: string[] = [];
  for (const ctx of chips) {
    if (trimmed.includes(ctx.mentionToken) || (ctx.kind === "element" && trimmed.includes("@element:"))) continue;
    if (ctx.kind === "frame" && chips.length === 1 && trimmed.includes("@frame:")) continue;
    toPrepend.push(ctx.mentionToken);
  }
  return toPrepend.length > 0 ? `${toPrepend.join(" ")} ${trimmed}` : trimmed;
}

export const isAutoApproveEnabled = () => autoApprove();
export const isAutoCompactEnabled = () => autoCompactEnabled();
export const isSessionCompacting = (slug: string): boolean => Boolean(compactingSessionByProject()[slug]);
export const activeAcpTurnStatus = (slug: string): AcpTurnStatus => turnViewByProject()[slug]?.status ?? "completed";
export const pendingPermissionsForProject = (slug: string) => pendingPermissionsByProject()[slug] ?? [];

export const chatSessionsForProject = (slug: string, includeArchived = false): ChatSession[] => {
  const list = chatSessionsByProject()[slug] ?? [];
  const filtered = includeArchived ? list : list.filter((s) => !s.archived);
  return [...filtered].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
};

export const activeChatSessionId = (slug: string): string | null =>
  activeSessionIdByProject()[slug] ?? chatSessionsByProject()[slug]?.[0]?.id ?? null;

export const activeChatSession = (slug: string): ChatSession | null => {
  const sessions = chatSessionsByProject()[slug] ?? [];
  const activeId = activeSessionIdByProject()[slug];
  return sessions.find((s) => s.id === activeId) ?? sessions[0] ?? null;
};

export const chatForProject = (slug: string): ChatMessage[] => activeChatSession(slug)?.messages ?? [];

export function sessionContextSnapshot(slug: string): SessionContextSnapshot {
  const session = activeChatSession(slug);
  const modelId = session?.agent?.modelId ?? activeAgentModel().id;
  return deriveSessionContextSnapshot(
    session?.messages ?? [],
    modelId,
    session?.compactedUpToMessageId,
  );
}

export const setActiveAcpHarness = (harness: AcpHarness, slug?: string) => {
  if (slug) discoverHarnessModels(slug, harness);
  if (acpHarness() === harness) return;
  const options = modelsForHarness(harness);
  const rememberedId = (lastModelsByHarness()[harness] ?? "").trim();
  const usableRemembered = rememberedId && !isStaleCrossHarnessModelId(rememberedId, harness);
  const chosen =
    (rememberedId ? options.find((model) => model.id === rememberedId) : undefined) ??
    options[0] ?? {
      id: usableRemembered ? rememberedId : defaultModelId(harness),
      label: usableRemembered ? rememberedId : agentHarnessLabel(harness),
      harness,
      provider: providerForHarness(harness),
    };
  setActiveAgentModel(chosen);
};

export const setActiveAgentModel = (model: AgentModelOption) => {
  const nextEffort = acpHarness() !== model.harness ? "default" : reasoningEffort();
  batch(() => {
    agentModelId.set(model.id);
    reasoningEffort.set(nextEffort);
    acpHarness.set(model.harness);
  });
  const slug = activeProjectSlug();
  if (slug) {
    updateSessionAgent(
      slug,
      activeChatSessionId(slug),
      { harness: model.harness, modelId: model.id, label: model.label },
      nextEffort,
    );
  }
  persistChatSelection(model.harness, model.id, nextEffort);
};

export function setAutoApprove(enabled: boolean): boolean {
  try {
    autoApprove.set(nativeSetAutoApprove(enabled));
    return true;
  } catch {
    showToast("Could not save file-write approval settings.", "error");
    return false;
  }
}

export function setAutoCompactEnabled(enabled: boolean): boolean {
  const prev = autoCompactEnabled();
  autoCompactEnabled.set(enabled);
  try {
    const current = nativeGetSettings();
    void nativeSaveSettings({ ...current, autoCompact: enabled }).catch((err: unknown) => {
      console.warn("Could not save auto-compact setting", err);
      autoCompactEnabled.set(prev);
      showToast("Could not save auto-compact settings.", "error");
    });
    return true;
  } catch {
    autoCompactEnabled.set(prev);
    showToast("Could not save auto-compact settings.", "error");
    return false;
  }
}

function setSessionCompacting(slug: string, compacting: boolean): void {
  compactingSessionByProject.update((prev) => {
    if (Boolean(prev[slug]) === compacting) return prev;
    if (!compacting) {
      const next = { ...prev };
      delete next[slug];
      return next;
    }
    return { ...prev, [slug]: true };
  });
}

function safeResetChatSession(slug: string, chatId: string): void {
  try {
    nativeAcpResetChatSession(slug, chatId);
  } catch {
  }
}

export function createNewChatSession(slug: string): ChatSession {
  const now = new Date().toISOString();
  const fresh: ChatSession = {
    id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: "New chat",
    createdAt: now,
    updatedAt: now,
    archived: false,
    messages: [],
    agent: selectedChatAgent(),
    reasoningEffort: reasoningEffort(),
  };
  batch(() => {
    chatSessionsByProject.update((prev) => ({ ...prev, [slug]: [fresh, ...(prev[slug] ?? [])] }));
    activeSessionIdByProject.update((prev) => ({ ...prev, [slug]: fresh.id }));
  });
  persistChatHistory(slug);
  return fresh;
}

export function selectChatSession(slug: string, sessionId: string): void {
  const target = (chatSessionsByProject()[slug] ?? []).find((s) => s.id === sessionId);
  if (!target) return;
  batch(() => {
    activeSessionIdByProject.update((prev) => ({ ...prev, [slug]: sessionId }));
    restoreSessionAgent(slug, target);
  });
  persistChatHistory(slug);
}

export function renameChatSession(slug: string, sessionId: string, title: string): void {
  const clean = title.trim();
  if (!clean) return;
  mapProjectSessions(slug, (s) => (s.id === sessionId ? { ...s, title: clean, updatedAt: new Date().toISOString() } : s));
  persistChatHistory(slug);
}

export function deleteChatSession(slug: string, sessionId: string): void {
  safeResetChatSession(slug, sessionId);
  const remaining = (chatSessionsByProject()[slug] ?? []).filter((s) => s.id !== sessionId);
  const nextId = activeChatSessionId(slug) === sessionId ? (remaining[0]?.id ?? null) : activeChatSessionId(slug);
  const nextSession = remaining.find((s) => s.id === nextId);
  batch(() => {
    chatSessionsByProject.update((prev) => ({ ...prev, [slug]: remaining }));
    activeSessionIdByProject.update((prev) => ({ ...prev, [slug]: nextId }));
    pendingChatByProject.update((map) => ({
      ...map,
      [slug]: (map[slug] ?? []).filter((message) => message.chatId !== sessionId),
    }));
    if (nextSession) restoreSessionAgent(slug, nextSession);
  });
  if (remaining.length === 0) createNewChatSession(slug);
  else persistChatHistory(slug);
}

export type CompactionResult =
  | { ok: true; compaction: ChatCompaction }
  | { ok: false; reason: string };

function compactTextLine(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function estimateTokensFromText(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    chars += msg.content.length;
    if (msg.changes) chars += msg.changes.length * 32;
    if (msg.activity) chars += msg.activity.length * 48;
  }
  return chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 0;
}

function collectCompactedProjectLines(slug: string): string[] {
  const project = projectBySlug(slug)?.project;
  if (!project) return [];
  const lines = [`Project: ${project.name} (${slug})`];
  const visibleFrames = project.frames.filter((f) => !f.hidden).slice(0, 16);
  if (visibleFrames.length > 0) {
    lines.push("Active frames:");
    for (const f of visibleFrames) {
      lines.push(`- ${f.id}: ${f.title} (${f.width}×${f.height}, ${f.file})`);
    }
  }
  return lines;
}

function collectChangedFilePaths(messages: readonly ChatMessage[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const msg of messages) {
    for (const change of msg.changes ?? []) {
      const clean = change.path.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        paths.push(clean);
      }
    }
  }
  return paths;
}

function collectLockedReferences(messages: readonly ChatMessage[]): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const msg of messages) {
    for (const card of msg.mcpCards ?? []) {
      if (seen.has(card.id)) continue;
      seen.add(card.id);
      labels.push(card.app ? `${card.title} (${card.app})` : card.title);
      if (labels.length >= 10) return labels;
    }
  }
  return labels;
}

function collectConversationDigest(messages: readonly ChatMessage[], budget: number): string[] {
  const turns = messages.filter(
    (m) => m.role !== "system" && m.guidance !== "unconfirmed" && Boolean(m.content.trim()),
  );
  if (turns.length === 0) return [];
  const selected: string[] = [];
  let remaining = budget;
  for (let idx = turns.length - 1; idx >= 0 && remaining > 40; idx--) {
    const msg = turns[idx];
    if (!msg) continue;
    const isRecent = turns.length - idx <= 4;
    const perLimit = Math.min(remaining, isRecent ? 420 : 180);
    const prefix = msg.role === "user" ? "User" : "Assistant";
    const line = `- ${prefix}: ${compactTextLine(msg.content, perLimit)}`;
    selected.push(line);
    remaining -= line.length + 1;
  }
  return selected.reverse();
}

function buildDeterministicCompactionSummary(
  slug: string,
  session: ChatSession,
  focus?: string,
): string {
  const relevant = sliceMessagesAfterCompaction(session.messages, session.compactedUpToMessageId);
  const sections: string[] = [];
  const cleanFocus = focus?.trim();
  if (cleanFocus) sections.push(`Focus: ${compactTextLine(cleanFocus, 300)}`);

  const projectLines = collectCompactedProjectLines(slug);
  if (projectLines.length > 0) sections.push(projectLines.join("\n"));

  const prior = session.compactionSummary?.trim();
  if (prior) {
    sections.push(`Earlier compacted context:\n${compactTextLine(prior, 1_200)}`);
  }

  const changedFiles = collectChangedFilePaths(relevant);
  if (changedFiles.length > 0) {
    sections.push(`Modified files: ${changedFiles.slice(0, 24).join(", ")}`);
  }

  const refs = collectLockedReferences(relevant);
  if (refs.length > 0) {
    sections.push(`References inspected: ${refs.join(", ")}`);
  }

  const digest = collectConversationDigest(relevant, 3_400);
  if (digest.length > 0) {
    sections.push(`Key turns:\n${digest.join("\n")}`);
  }

  const joined = sections.join("\n\n").trim();
  if (!joined) return `Project: ${slug}. Continuing fresh thread.`;
  return joined.length <= 6_000 ? joined : `${joined.slice(0, 5_999).trimEnd()}…`;
}

function runSessionCompaction(
  slug: string,
  session: ChatSession,
  mode: "auto" | "manual",
  focus?: string,
): ChatCompaction {
  setSessionCompacting(slug, true);
  try {
    const modelId = session.agent?.modelId ?? activeAgentModel().id;
    const snapshot = deriveSessionContextSnapshot(session.messages, modelId, session.compactedUpToMessageId);
    const relevant = sliceMessagesAfterCompaction(session.messages, session.compactedUpToMessageId);
    const summary = buildDeterministicCompactionSummary(slug, session, focus);
    const beforeTokens = snapshot.usedTokens > 0 ? snapshot.usedTokens : estimateMessagesTokens(relevant);
    const afterTokens = estimateTokensFromText(summary);
    const cleanFocus = focus?.trim() || undefined;
    const compaction: ChatCompaction = {
      id: `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      mode,
      ...(beforeTokens > 0 ? { beforeTokens } : {}),
      afterTokens,
      summary,
      ...(cleanFocus ? { focus: cleanFocus } : {}),
    };
    const now = new Date().toISOString();
    batch(() => {
      const dividerMsgId = appendChatMessage(slug, "system", "", { compaction }, session.id);
      mapProjectSessions(slug, (s) =>
        s.id !== session.id
          ? s
          : {
              ...s,
              compactionSummary: summary,
              compactedUpToMessageId: dividerMsgId,
              pendingSessionRestart: true,
              autoCompactPending: false,
              updatedAt: now,
            },
      );
    });
    safeResetChatSession(slug, session.id);
    persistChatHistory(slug, true);
    return compaction;
  } finally {
    setSessionCompacting(slug, false);
  }
}

export function compactionBlockedReason(slug: string): string | null {
  if (isSessionCompacting(slug)) return "Already compacting context.";
  if (isAgentBusy(slug)) return "Wait for the current turn to finish.";
  if (pendingQuestionForProject(slug)) return "Answer the pending question first.";
  if (pendingPermissionsForProject(slug).length > 0) return "Resolve pending approvals first.";
  const session = activeChatSession(slug);
  if (!session) return "Start a conversation first.";
  const snapshot = sessionContextSnapshot(slug);
  if (snapshot.totals.turnsSinceCompaction < 2) {
    return "At least 2 turns needed before compacting.";
  }
  return null;
}

export function compactChatSession(slug: string, focus?: string): CompactionResult {
  const blocked = compactionBlockedReason(slug);
  if (blocked) return { ok: false, reason: blocked };
  const session = activeChatSession(slug);
  if (!session) return { ok: false, reason: "Start a conversation first." };
  const compaction = runSessionCompaction(slug, session, "manual", focus);
  return { ok: true, compaction };
}

export function continueInNewChatSession(slug: string): ChatSession | null {
  if (isAgentBusy(slug) || isSessionCompacting(slug)) return null;
  const previous = activeChatSession(slug);
  if (!previous || previous.messages.length === 0) return createNewChatSession(slug);

  const snapshot = sessionContextSnapshot(slug);
  const relevant = sliceMessagesAfterCompaction(previous.messages, previous.compactedUpToMessageId);
  const hasPostTurns = relevant.some((m) => m.role !== "system" && Boolean(m.content.trim()));
  const summary =
    !hasPostTurns && previous.compactionSummary?.trim()
      ? previous.compactionSummary.trim()
      : buildDeterministicCompactionSummary(slug, previous);
  const beforeTokens = snapshot.usedTokens > 0 ? snapshot.usedTokens : estimateMessagesTokens(relevant);
  const afterTokens = estimateTokensFromText(summary);
  const now = new Date().toISOString();
  const compaction: ChatCompaction = {
    id: `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    mode: "manual",
    ...(beforeTokens > 0 ? { beforeTokens } : {}),
    afterTokens,
    summary,
  };
  const dividerMsg: ChatMessage = {
    id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role: "system",
    content: "",
    createdAt: now,
    compaction,
  };
  const fresh: ChatSession = {
    id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: previous.title && previous.title !== "New chat" ? previous.title : "New chat",
    createdAt: now,
    updatedAt: now,
    archived: false,
    messages: [dividerMsg],
    agent: previous.agent ?? selectedChatAgent(),
    reasoningEffort: previous.reasoningEffort ?? reasoningEffort(),
    compactionSummary: summary,
    compactedUpToMessageId: dividerMsg.id,
    pendingSessionRestart: true,
    autoCompactPending: false,
  };
  batch(() => {
    chatSessionsByProject.update((prev) => ({ ...prev, [slug]: [fresh, ...(prev[slug] ?? [])] }));
    activeSessionIdByProject.update((prev) => ({ ...prev, [slug]: fresh.id }));
  });
  persistChatHistory(slug, true);
  return fresh;
}

export function toggleChatSessionArchived(slug: string, sessionId: string): void {
  mapProjectSessions(slug, (s) => (s.id === sessionId ? { ...s, archived: !s.archived } : s));
  persistChatHistory(slug);
}

interface AppendChatExtra {
  steps?: TraceStep[]; stepDurationMs?: number; mcpCards?: McpSearchCard[]; reasoningEffort?: ReasoningEffort;
  guidance?: ChatMessage["guidance"]; agent?: ChatAgent; handoff?: ChatHandoff; compaction?: ChatCompaction;
  activity?: AgentActivityStep[]; changes?: TurnChange[]; turnStatus?: ChatMessage["turnStatus"]; startedAtMs?: number;
}

function deriveInitialSessionTitle(currentTitle: string, role: ChatMessage["role"], content: string): string {
  if (role !== "user" || (currentTitle !== "New chat" && currentTitle !== "Initial design session")) {
    return currentTitle;
  }
  const singleLine = content.replace(/\s+/g, " ").trim();
  if (!singleLine) return currentTitle;
  if (singleLine.length <= 96) return singleLine;
  const cut = singleLine.slice(0, 96);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 48 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function buildChatMessage(id: string, now: string, role: ChatMessage["role"], content: string, extra?: AppendChatExtra): ChatMessage {
  const msg: ChatMessage = { id, role, content, createdAt: now };
  if (!extra) return msg;
  if (extra.steps) msg.steps = extra.steps;
  if (extra.stepDurationMs !== undefined) msg.stepDurationMs = extra.stepDurationMs;
  if (extra.mcpCards && extra.mcpCards.length > 0) msg.mcpCards = extra.mcpCards;
  if (extra.reasoningEffort && extra.reasoningEffort !== "default") msg.reasoningEffort = extra.reasoningEffort;
  if (extra.guidance) msg.guidance = extra.guidance;
  if (extra.agent) msg.agent = extra.agent;
  if (extra.handoff) msg.handoff = extra.handoff;
  if (extra.compaction) msg.compaction = extra.compaction;
  if (extra.activity) msg.activity = extra.activity;
  if (extra.changes) msg.changes = extra.changes;
  if (extra.turnStatus) msg.turnStatus = extra.turnStatus;
  if (extra.startedAtMs !== undefined) msg.startedAtMs = extra.startedAtMs;
  return msg;
}

function appendChatMessage(
  slug: string,
  role: ChatMessage["role"],
  content: string,
  extra?: AppendChatExtra,
  chatId = ensureActiveSession(slug).id,
): string {
  const id = `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  const msg = buildChatMessage(id, now, role, content, extra);
  mapProjectSessions(slug, (s) =>
    s.id !== chatId
      ? s
      : { ...s, title: deriveInitialSessionTitle(s.title, role, content), updatedAt: now, messages: [...s.messages, msg] },
  );
  return id;
}

function updateSessionMessage(
  slug: string,
  chatId: string,
  msgId: string,
  update: (message: ChatMessage) => ChatMessage,
): void {
  chatSessionsByProject.update((prev) => {
    const sessions = prev[slug] ?? [];
    const sessionIndex = sessions.findIndex((session) => session.id === chatId);
    const session = sessions[sessionIndex];
    if (!session) return prev;
    const lastIndex = session.messages.length - 1;
    const index =
      session.messages[lastIndex]?.id === msgId
        ? lastIndex
        : session.messages.findIndex((message) => message.id === msgId);
    const current = session.messages[index];
    if (!current) return prev;
    const next = update(current);
    if (next === current) return prev;
    const messages = session.messages.slice();
    messages[index] = next;
    const nextSessions = sessions.slice();
    nextSessions[sessionIndex] = { ...session, messages };
    return { ...prev, [slug]: nextSessions };
  });
}

function updateTurnMessage(turn: RunningTurn, update: (message: ChatMessage) => ChatMessage): void {
  updateSessionMessage(turn.slug, turn.chatId, turn.assistantMsgId, update);
}

const elapsedTurnMs = (turn: RunningTurn): number => Math.max(0, Date.now() - turn.startedAtMs);
const isRunningThoughtOrPhase = (step: AgentActivityStep): boolean =>
  step.status === "running" && (step.kind === "think" || step.kind === "phase");

function completeRunningThoughtAndPhaseSteps(turn: RunningTurn): void {
  if (!turn.hasRunningThoughtOrPhase) return;
  turn.hasRunningThoughtOrPhase = false;
  updateTurnMessage(turn, (message) => {
    const activity = message.activity;
    if (!activity?.some(isRunningThoughtOrPhase)) return message;
    return {
      ...message,
      activity: activity.map((step) => (isRunningThoughtOrPhase(step) ? finishActivityStep(step) : step)),
    };
  });
}

function appendThoughtChunk(turn: RunningTurn, rawChunk: string): void {
  const cleaned = rawChunk.startsWith("[thought] ")
    ? rawChunk.slice("[thought] ".length)
    : rawChunk.replace(/^\[thought\]/, "");
  if (!cleaned) return;

  const session = chatSessionsByProject()[turn.slug]?.find((s) => s.id === turn.chatId);
  const activeMsg = session?.messages.find((m) => m.id === turn.assistantMsgId);
  const lastStep = activeMsg?.activity?.[activeMsg.activity.length - 1];
  const runningThought = lastStep && lastStep.kind === "think" && lastStep.status === "running" ? lastStep : null;

  if (!runningThought) {
    if (!cleaned.trim()) return;
    turn.thoughtSegment += 1;
  }

  const stepId = runningThought ? runningThought.id : `thought-seg-${turn.thoughtSegment}`;
  const prevRaw = runningThought ? (turn.thoughtRawByStep.get(stepId) ?? runningThought.meta ?? "") : "";
  const combined = prevRaw ? `${prevRaw}${cleaned}` : cleaned.trimStart();
  turn.thoughtRawByStep.set(stepId, combined);

  const headingMatch = /^\*\*([^*]{2,48})\*\*/.exec(combined);
  turn.hasRunningThoughtOrPhase = true;
  upsertActivityStep(turn, {
    id: stepId,
    label: headingMatch ? headingMatch[1].trim() : "Thinking",
    kind: "think",
    meta: headingMatch ? combined.slice(headingMatch[0].length).trimStart() : combined,
    status: "running",
    ts: elapsedTurnMs(turn),
  });
}

function cleanAssistantDelta(turn: RunningTurn, rawDelta: string): string {
  let delta = rawDelta;
  if (delta.includes("Model metadata for ")) {
    delta = delta.replace(CODEX_METADATA_WARNING_RE, "");
    if (!delta) return "";
  }
  if (delta.includes("<think>")) {
    const extracted: string[] = [];
    delta = delta.replace(/<think>([\s\S]*?)<\/think>/g, (_m, inner: string) => {
      if (inner.trim()) extracted.push(inner.trim());
      return "";
    });
    for (const th of extracted) appendThoughtChunk(turn, th);
  }
  return delta;
}

function flushStreamingText(turn: RunningTurn): void {
  if (!turn.pendingText) return;
  const raw = turn.pendingText;
  turn.pendingText = "";
  const delta = cleanAssistantDelta(turn, raw);
  if (!delta) return;
  completeRunningThoughtAndPhaseSteps(turn);
  turn.liveText += delta;
  streamingTextByProject.update((prev) => ({
    ...prev,
    [turn.slug]: { msgId: turn.assistantMsgId, text: turn.liveText },
  }));
}

function commitStreamingText(turn: RunningTurn): void {
  if (turn.textFlushTimer !== undefined) {
    clearTimeout(turn.textFlushTimer);
    turn.textFlushTimer = undefined;
  }
  if (turn.pendingText) {
    const raw = turn.pendingText;
    turn.pendingText = "";
    const delta = cleanAssistantDelta(turn, raw);
    if (delta) {
      completeRunningThoughtAndPhaseSteps(turn);
      turn.liveText += delta;
    }
  }
  if (!turn.liveText) {
    clearStreamingText(turn.slug);
    return;
  }
  const committed = turn.liveText;
  turn.liveText = "";
  batch(() => {
    updateTurnMessage(turn, (message) => ({ ...message, content: message.content + committed }));
    clearStreamingText(turn.slug);
  });
}

function queueAssistantText(turn: RunningTurn, delta: string): void {
  if (!delta) return;
  turn.pendingText += delta;
  if (turn.textFlushTimer !== undefined) return;
  turn.textFlushTimer = setTimeout(() => {
    turn.textFlushTimer = undefined;
    if (runningTurns.get(turn.slug) === turn) flushStreamingText(turn);
  }, STREAM_BATCH_INTERVAL_MS);
}

function upsertActivityStep(turn: RunningTurn, step: AgentActivityStep): void {
  updateTurnMessage(turn, (message) => {
    const activity = message.activity ?? [];
    if (!activity.some((existing) => existing.id === step.id)) {
      return { ...message, activity: [...activity, step] };
    }
    return {
      ...message,
      activity: activity.map((existing) => {
        if (existing.id !== step.id) return existing;
        const detail = step.detail ?? existing.detail;
        const meta = step.meta ?? existing.meta;
        return {
          ...existing,
          ...step,
          ...(detail ? { detail } : {}),
          ...(meta ? { meta } : {}),
        };
      }),
    };
  });
}

function mergeActivityUsage(turn: RunningTurn, incoming: TurnUsage | undefined): void {
  if (incoming) {
    updateTurnMessage(turn, (message) => ({ ...message, usage: mergeTurnUsage(message.usage, incoming) }));
  }
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseMcpCardsPayload(raw: string | null | undefined): McpSearchCard[] {
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: unknown[] = parsed;
    const cards: McpSearchCard[] = [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const id = optionalTrimmedString(item.id);
      const title = optionalTrimmedString(item.title);
      if (!id || !title) continue;
      const card: McpSearchCard = { id, title };
      for (const key of OPTIONAL_CARD_KEYS) {
        const val = optionalTrimmedString(item[key]);
        if (val) card[key] = val;
      }
      cards.push(card);
    }
    return cards;
  } catch {
    return [];
  }
}

export function mergeMcpCards(existing: McpSearchCard[] | undefined, incoming: McpSearchCard[]): McpSearchCard[] {
  if (incoming.length === 0) return existing ?? [];
  const next = existing ? existing.slice() : [];
  const indexById = new Map(next.map((c, idx) => [c.id, idx]));
  for (const card of incoming) {
    const idx = indexById.get(card.id);
    if (idx === undefined) {
      indexById.set(card.id, next.length);
      next.push(card);
      continue;
    }
    const prev = next[idx];
    if (!prev) continue;
    const merged: McpSearchCard = { ...prev, ...(card.title ? { title: card.title } : {}) };
    for (const key of OPTIONAL_CARD_KEYS) {
      if (!prev[key] && card[key]) merged[key] = card[key];
    }
    next[idx] = merged;
  }
  return next;
}

function appendMcpCards(turn: RunningTurn, incoming: McpSearchCard[]): void {
  if (incoming.length === 0) return;
  updateTurnMessage(turn, (message) => ({ ...message, mcpCards: mergeMcpCards(message.mcpCards, incoming) }));
}

const isFrameIdBoundaryChar = (ch: string | undefined): boolean => !ch || !/[a-zA-Z0-9_-]/.test(ch);

function hasBoundedToken(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length] : undefined;
    if (isFrameIdBoundaryChar(before) && isFrameIdBoundaryChar(after)) return true;
    from = idx + 1;
  }
  return false;
}

interface SortedFrameIndices {
  byFile: number[];
  byId: number[];
}

const sortedFramesCache = new WeakMap<ReadonlyArray<{ id: string; file: string }>, SortedFrameIndices>();

function getSortedFrameIndices(frames: ReadonlyArray<{ id: string; file: string }>): SortedFrameIndices {
  let cached = sortedFramesCache.get(frames);
  if (!cached) {
    const indices = frames.map((_, i) => i);
    cached = {
      byFile: [...indices].sort((a, b) => (frames[b]?.file.length ?? 0) - (frames[a]?.file.length ?? 0)),
      byId: [...indices].sort((a, b) => (frames[b]?.id.length ?? 0) - (frames[a]?.id.length ?? 0)),
    };
    sortedFramesCache.set(frames, cached);
  }
  return cached;
}

export function matchFrameInText<T extends { id: string; file: string }>(
  frames: ReadonlyArray<T>,
  text: string,
): T | undefined {
  const clean = text.trim();
  if (!clean || frames.length === 0) return undefined;
  const { byFile, byId } = getSortedFrameIndices(frames);
  for (const idx of byFile) {
    const frame = frames[idx];
    if (frame?.file && (clean === frame.file || clean.endsWith(`/${frame.file}`) || hasBoundedToken(clean, frame.file))) {
      return frame;
    }
  }
  for (const idx of byId) {
    const frame = frames[idx];
    if (frame && hasBoundedToken(clean, frame.id)) return frame;
  }
  return undefined;
}

export function extractMentionedFrameIds(prompt: string, frames: ReadonlyArray<{ id: string }>): string[] {
  if (!prompt || frames.length === 0) return [];
  const valid = new Set(frames.map((f) => f.id));
  const found: string[] = [];
  for (const match of prompt.matchAll(/@frame:([a-zA-Z0-9_-]+)/g)) {
    const id = match[1];
    if (id && valid.has(id) && !found.includes(id)) found.push(id);
  }
  return found;
}

function appendTurnChange(turn: RunningTurn, relPath: string): void {
  const clean = relPath.trim();
  if (!clean) return;
  updateTurnMessage(turn, (message) => {
    if (message.turnCheckpointId !== turn.turnId) return message;
    const changes = message.changes ?? [];
    return changes.some((c) => c.path === clean)
      ? message
      : { ...message, changes: [...changes, { path: clean, action: "edited" }] };
  });
  const matched = matchFrameInText(projectBySlug(turn.slug)?.project.frames ?? [], clean);
  if (matched) focusWorkingFrame(turn.slug, matched.id);
}

function finishActivityStep(step: AgentActivityStep): AgentActivityStep {
  return {
    ...step,
    status: "done",
    label: step.kind === "think" && step.label === "Thinking" ? "Thought" : step.label,
  };
}

const UPSTREAM_ERROR_NOTICE_RE = /^(?:⚠|⚠️|Error:)\s/u;
const SYSTEM_ERROR_CARD_RE = /^Error:\s*([\s\S]+)$/i;
const LEADING_ERROR_PREFIX_RE = /^(?:(?:⚠|⚠️)\s*|(?:acp\s+turn\s+error|api\s+error|error)\s*:\s*)+/iu;

function normalizeErrorForMatch(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .trim()
    .replace(LEADING_ERROR_PREFIX_RE, "")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "")
    .trim()
    .toLowerCase();
}

export function assistantAlreadyShowsError(assistantContent: string, errorText: string): boolean {
  const normError = normalizeErrorForMatch(errorText);
  if (!normError) return false;
  const normAssistant = normalizeErrorForMatch(assistantContent);
  if (!normAssistant) return false;
  if (normAssistant === normError) return true;

  for (const line of assistantContent.split(/\r?\n/)) {
    const normLine = normalizeErrorForMatch(line);
    if (!normLine) continue;
    if (normLine === normError) return true;
    if (normError.length >= 16 && normLine.endsWith(normError)) return true;
    if (normLine.length >= 16 && normError.endsWith(`: ${normLine}`)) return true;
  }

  if (normError.length >= 16 && normAssistant.endsWith(normError)) return true;
  if (normAssistant.length >= 16 && normError.endsWith(`: ${normAssistant}`)) return true;
  return false;
}

export function filterRedundantSystemErrors(messages: readonly ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system" && !msg.compaction && !(msg.steps && msg.steps.length > 0)) {
      const errorMatch = SYSTEM_ERROR_CARD_RE.exec(msg.content.trim());
      if (errorMatch?.[1]) {
        const prev = result[result.length - 1];
        if (prev && (prev.role === "assistant" || prev.role === "system") && assistantAlreadyShowsError(prev.content, errorMatch[1])) {
          continue;
        }
      }
    }
    result.push(msg);
  }
  return result;
}

export function isErrorOnlyAssistantText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !UPSTREAM_ERROR_NOTICE_RE.test(trimmed)) return false;
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length <= 3;
}

export function shouldOfferContinueForMessage(msg: ChatMessage, isLatestAssistant: boolean): boolean {
  if (!isLatestAssistant || msg.role !== "assistant" || msg.turnStatus === "running") return false;
  if (msg.turnStatus === "failed" || msg.turnStatus === "cancelled") return true;
  return isErrorOnlyAssistantText(msg.content);
}

function extractLeadingContextTokens(content: string): string {
  const tokens: string[] = [];
  let rest = content.trim();
  while (rest.length > 0) {
    const elem = /^(@element:[^\s]+(?:\s*>\s*[^\s]+)*)(?:\s+([\s\S]*))?$/.exec(rest);
    if (elem?.[1]) {
      tokens.push(elem[1].trim());
      rest = (elem[2] ?? "").trimStart();
      continue;
    }
    const frameOrRef = /^(@(?:frame|ref):[^\s]+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (frameOrRef?.[1]) {
      tokens.push(frameOrRef[1].trim());
      rest = (frameOrRef[2] ?? "").trimStart();
      continue;
    }
    break;
  }
  return tokens.join(" ");
}

export function buildContinuePrompt(messages: readonly ChatMessage[], assistantMsgId: string): string {
  const idx = messages.findIndex((m) => m.id === assistantMsgId);
  if (idx <= 0) return "continue";
  for (let i = idx - 1; i >= 0; i--) {
    const prev = messages[i];
    if (prev?.role !== "user") continue;
    const prefix = extractLeadingContextTokens(prev.content);
    return prefix ? `${prefix} continue` : "continue";
  }
  return "continue";
}

const CREATE_SCREEN_VERB_RE = /\b(?:create|add|generate|build|design|make|scaffold|spin\s+up)\b/i;
const CREATE_SCREEN_NEW_TARGET_RE =
  /\b(?:\d+|one|two|three|four|five|six|seven|eight|a\s+few|several|some|more|new|additional|extra|another)\b(?:\s+[A-Za-z0-9_-]+){0,3}\s+(?:screens?|frames?|pages?|views?|artboards?|variants?)\b/i;
const CREATE_SCREEN_SHORT_RE =
  /\b(?:create|add|generate|build|design|scaffold|spin\s+up)\s+(?:a\s+)?(?:new\s+)?(?:[A-Za-z0-9_-]+\s+){0,2}(?:screen|frame|page|view|artboard)\b/i;

export function isCreateNewScreensPrompt(prompt: string, mentionedFrameIds: readonly string[]): boolean {
  if (mentionedFrameIds.length > 0) return false;
  const cleaned = prompt.replace(/(?:^|\s)(?:\$|\/skill:)[A-Za-z][A-Za-z0-9._-]*/g, " ").trim();
  if (!cleaned) return false;
  if (CREATE_SCREEN_VERB_RE.test(cleaned) && CREATE_SCREEN_NEW_TARGET_RE.test(cleaned)) return true;
  return CREATE_SCREEN_SHORT_RE.test(cleaned);
}

function finishAssistantMessage(
  message: ChatMessage,
  turnStatus: "done" | "cancelled" | "failed",
  elapsed: number,
): ChatMessage {
  const resolvedStatus = turnStatus === "done" && isErrorOnlyAssistantText(message.content) ? "failed" : turnStatus;
  return {
    ...message,
    turnStatus: resolvedStatus,
    stepDurationMs: Math.max(message.stepDurationMs ?? 0, elapsed),
    activity: message.activity?.map((step) => (step.status === "running" ? finishActivityStep(step) : step)),
  };
}

function desiredTurnReverted(
  turnId: string,
  current: boolean,
  topUndoTurnId: string | null,
  revertedSet: ReadonlySet<string>,
): boolean {
  if (revertedSet.has(turnId)) return true;
  if (topUndoTurnId === turnId) return false;
  return current;
}

export function syncTurnRevertedFlags(
  slug: string,
  state: { topUndoTurnId: string | null; topRedoTurnId: string | null; revertedTurnIds: readonly string[] },
): void {
  const sessions = chatSessionsByProject()[slug];
  if (!sessions || sessions.length === 0) return;
  const revertedSet = new Set(state.revertedTurnIds);
  let changed = false;
  const nextSessions = sessions.map((session) => {
    let sessionChanged = false;
    const nextMessages = session.messages.map((msg) => {
      const id = msg.turnCheckpointId;
      if (!id) return msg;
      const desired = desiredTurnReverted(id, Boolean(msg.reverted), state.topUndoTurnId, revertedSet);
      if (desired === Boolean(msg.reverted)) return msg;
      sessionChanged = true;
      return { ...msg, reverted: desired };
    });
    if (!sessionChanged) return session;
    changed = true;
    return { ...session, messages: nextMessages };
  });
  if (!changed) return;
  chatSessionsByProject.update((prev) => ({ ...prev, [slug]: nextSessions }));
  persistChatHistory(slug);
}

export function toggleTurnUndo(slug: string, msgId: string): void {
  const target = chatForProject(slug).find((m) => m.id === msgId);
  if (!target?.turnCheckpointId) return;
  const nextReverted = !target.reverted;
  const restored = nextReverted ? undoProject(slug, target.turnCheckpointId) : redoProject(slug, target.turnCheckpointId);
  if (!restored) return;
  updateSessionMessage(slug, ensureActiveSession(slug).id, msgId, (m) => ({ ...m, reverted: nextReverted }));
  persistChatHistory(slug);
}

function defaultSquadSlotList(count = 3): SquadSlotConfig[] {
  const registry = harnessRegistry().filter(isHarnessSelectable);
  const activeId = acpHarness();
  const pickedHarnesses: Array<{ id: AcpHarness; model: string }> = [];
  const seen = new Set<string>();

  for (const id of [activeId, "grok", "claude", "codex", "opencode"]) {
    if (seen.has(id)) continue;
    const entry = registry.find((h) => h.id === id);
    if (!entry) continue;
    seen.add(id);
    const savedModel = (lastModelsByHarness()[id] ?? "").trim();
    pickedHarnesses.push({
      id: entry.id,
      model: id === activeId ? agentModelId() : (entry.defaultModel || savedModel || defaultModelId(entry.id)),
    });
  }
  if (pickedHarnesses.length === 0) pickedHarnesses.push({ id: activeId, model: agentModelId() });

  const slots: SquadSlotConfig[] = [];
  for (let i = 0; i < count; i += 1) {
    const base = pickedHarnesses[i % pickedHarnesses.length] ?? { id: activeId, model: agentModelId() };
    slots.push({
      id: `slot-${i + 1}`,
      harness: base.id,
      model: base.model,
      effort: base.id === activeId ? reasoningEffort() : "high",
      color: squadColorAt(i),
    });
  }
  return slots;
}

export const configuredSquadSlots = (): SquadSlotConfig[] => customSquadSlots() ?? defaultSquadSlotList(3);

function ensureCustomSquadSlots(): SquadSlotConfig[] {
  const current = customSquadSlots();
  if (current) return current;
  const defaults = defaultSquadSlotList(3);
  customSquadSlots.set(defaults);
  return defaults;
}

function patchSquadSlot(index: number, patch: Partial<SquadSlotConfig>): void {
  const list = ensureCustomSquadSlots();
  if (index >= 0 && index < list.length) {
    customSquadSlots.set(list.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)));
  }
}

export function setSquadSlotHarness(index: number, harness: AcpHarness, slug?: string): void {
  const list = ensureCustomSquadSlots();
  const current = list[index];
  if (!current) return;
  if (slug) discoverHarnessModels(slug, harness);
  const entry = harnessRegistry().find((h) => h.id === harness);
  const savedModel = (lastModelsByHarness()[harness] ?? "").trim();
  const model = harness === acpHarness()
    ? agentModelId()
    : (entry?.defaultModel || savedModel || modelsForHarness(harness)[0]?.id || defaultModelId(harness));
  const validEfforts = effortsForHarness(harness);
  const effort = validEfforts.some((e) => e.id === current.effort)
    ? current.effort
    : (validEfforts.find((e) => e.id === "high")?.id ?? "default");
  patchSquadSlot(index, { harness, model, effort });
}

export const setSquadSlotModel = (index: number, model: string): void => patchSquadSlot(index, { model });
export const setSquadSlotEffort = (index: number, effort: string): void => patchSquadSlot(index, { effort });

export function addSquadSlot(): void {
  const list = ensureCustomSquadSlots();
  if (list.length >= MAX_SQUAD_PLAYERS) return;
  const defaults = defaultSquadSlotList(list.length + 1);
  const next = defaults[list.length] ?? list[0];
  if (!next) return;
  customSquadSlots.set([
    ...list,
    { id: `slot-${Date.now()}`, harness: next.harness, model: next.model, effort: next.effort || "high", color: squadColorAt(list.length) },
  ]);
}

export function removeSquadSlot(index: number): void {
  const list = ensureCustomSquadSlots();
  if (list.length <= 2 || index < 0 || index >= list.length) return;
  customSquadSlots.set(list.filter((_, i) => i !== index).map((slot, i) => ({ ...slot, color: squadColorAt(i) })));
}

export const resetSquadSlots = (): void => customSquadSlots.set(null);

export function resolveSquadSlotDisplayLabel(harness: AcpHarness, model: string): string {
  return resolveCompactAgentLabel(harness, model);
}

function pickSquadSlots(count: number): ResolvedSquadSlot[] {
  const configured = configuredSquadSlots();
  const activeId = acpHarness();
  const limit = Math.min(count, configured.length);
  const slots: ResolvedSquadSlot[] = [];
  for (let i = 0; i < limit; i += 1) {
    const cfg = configured[i];
    if (!cfg) continue;
    slots.push({
      harness: cfg.harness,
      label: resolveSquadSlotDisplayLabel(cfg.harness, cfg.model),
      model: cfg.model,
      effort: cfg.effort || (cfg.harness === activeId ? reasoningEffort() : "high"),
      color: cfg.color,
    });
  }
  return slots;
}

function updateSquadPlayerState(slug: string, playerId: string, patch: Partial<SquadPlayer>): void {
  squadPlayersByProject.update((map) => ({
    ...map,
    [slug]: (map[slug] ?? []).map((p) => (p.id === playerId ? { ...p, ...patch } : p)),
  }));
}

function makeSquadPlayer(
  id: string,
  turnId: string,
  slot: ResolvedSquadSlot,
  slotIndex: number,
  frame: { id: string; title: string },
  action: string,
  status: SquadPlayer["status"],
): SquadPlayer {
  return {
    id, turnId, harness: slot.harness, label: slot.label, color: slot.color,
    slotIndex, model: slot.model,
    frameId: frame.id, frameTitle: frame.title, phase: "thinking", action, status,
  };
}

function launchSquadWorkerForFrame(
  slug: string,
  queueState: SquadQueueState,
  slot: ResolvedSquadSlot,
  slotIndex: number,
  frame: { id: string; title: string; file: string },
  delayMs: number,
): { player: SquadPlayer; worker?: RunningSquadWorker } {
  const playerId = `squad-${Date.now()}-${slotIndex + 1}-${frame.id}`;
  const workerPrompt = [
    queueState.userPrompt,
    "",
    `[PARALLEL SCREEN SQUAD: Player ${slotIndex + 1} (${slot.label}) · ${queueState.totalFrames} total screens]`,
    `You OWN ONLY frameId="${frame.id}" ("${frame.title}", file: ${frame.file}).`,
    "Teammates are building the other frames simultaneously in parallel.",
    `- Call get_context(frames: ["${frame.id}"], includeTokens: true) once so you match _system/tokens.json & design.md. Do NOT re-fetch external references or read other screens.`,
    `- Apply changes ONLY to files: [{ frameId: "${frame.id}", ... }] (do NOT pass tokensPatch or designMd, and do NOT modify other frames).`,
    "- Keep it fast and lean: use <lane-icon> (Phosphor) instead of raw SVG icons, at most 1 custom image if needed, targeted edit_file for any follow-up fix, and at most 1 get_design_screenshot check.",
    `- Build "${frame.title}" with working interactive JS, Light/Dark parity, and zero warnings, then reply in 1 short line.`,
  ].join("\n");

  try {
    const handle = nativeAcpStartTurn({
      slug, harness: slot.harness, prompt: workerPrompt, autoApprove: autoApprove(),
      chatId: `${queueState.chatId}::squad-${slotIndex + 1}`,
      options: { model: slot.model, effort: slot.effort, restartSession: true },
    });
    const player = makeSquadPlayer(playerId, handle.turnId, slot, slotIndex, frame, "Connecting", "running");
    const worker: RunningSquadWorker = {
      slug, chatId: queueState.chatId, assistantMsgId: queueState.assistantMsgId, slotIndex, slot, player,
      lastEventSeq: 0, observedStatus: handle.status, readingBatch: false, lastLiveSyncAt: Date.now(), summaryText: "",
      timer: setTimeout(() => void readSquadWorkerBatch(worker), delayMs),
    };
    snapshotAgentBeforeLayers(slug, frame.id, layersForFrame(slug, frame.id));
    return { player, worker };
  } catch (err) {
    appendChatMessage(slug, "system", `${slot.label} (${frame.title}) failed to start: ${String(err)}`, undefined, queueState.chatId);
    return { player: makeSquadPlayer(playerId, "", slot, slotIndex, frame, "Failed", "error") };
  }
}

function dispatchSquadWorkers(
  slug: string, session: ChatSession, userPrompt: string,
  frames: Array<{ id: string; title: string; file: string }>,
  appendMessages: boolean, existingAssistantMsgId?: string, displayText?: string,
): void {
  if (frames.length === 0) return;
  const slots = pickSquadSlots(Math.min(frames.length, configuredSquadSlots().length));
  const firstSlot = slots[0];
  if (!firstSlot) return;

  const initialFrames = frames.slice(0, slots.length);
  const chatId = session.id;
  let assistantMsgId = existingAssistantMsgId ?? "";

  batch(() => {
    if (appendMessages) {
      appendChatMessage(slug, "user", displayText ?? userPrompt, { reasoningEffort: normalizeEffort(reasoningEffort()) }, chatId);
    }
    if (!assistantMsgId) {
      assistantMsgId = appendChatMessage(slug, "assistant", "", {
        turnStatus: "running", startedAtMs: Date.now(), stepDurationMs: 0,
        agent: { harness: firstSlot.harness, label: `Squad (${slots.length} players)`, modelId: firstSlot.model },
      }, chatId);
    }
  });

  const queueState: SquadQueueState = {
    userPrompt, chatId, assistantMsgId, totalFrames: frames.length, queue: frames.slice(slots.length), completedRecaps: [],
  };
  pendingSquadQueueByProject.set(slug, queueState);

  const workers: RunningSquadWorker[] = [];
  const players: SquadPlayer[] = [];
  for (let idx = 0; idx < initialFrames.length; idx += 1) {
    const frame = initialFrames[idx];
    const slot = slots[idx];
    if (!frame || !slot) continue;
    const launched = launchSquadWorkerForFrame(slug, queueState, slot, idx, frame, 40 * idx);
    players.push(launched.player);
    if (launched.worker) workers.push(launched.worker);
    else queueState.completedRecaps.push({ label: launched.player.label, slotIndex: launched.player.slotIndex, frameTitle: launched.player.frameTitle, status: "error" });
  }

  runningSquadByProject.set(slug, workers);
  squadPlayersByProject.update((map) => ({ ...map, [slug]: players }));
  setTurnView(slug, workers.length > 0 ? "running" : "failed", players.filter((p) => p.status === "running").map((p) => p.frameId));
  persistChatHistory(slug);
}

function applySquadWorkerEvent(worker: RunningSquadWorker, ev: AcpTurnEvent): boolean {
  const { slug, player } = worker;
  if (ev.kind === "text") {
    worker.summaryText += ev.message;
    return false;
  }
  if (ev.kind === "tool") {
    const label = ev.toolName?.trim() || ev.message.trim() || "tool";
    const activity = classifyCanvasActivity(label, ev.meta ?? undefined, ev.toolKind ?? undefined);
    updateSquadPlayerState(slug, player.id, { phase: activity.phase, action: activity.action });
    if (activity.phase === "writing" || activity.phase === "reviewing") {
      primeAgentTargetsFromText(
        slug,
        player.frameId,
        `${ev.meta ?? ""} ${ev.toolName ?? ""} ${ev.message} ${(ev.detail ?? "").slice(0, 4000)}`,
        {
          agentId: player.id,
          agentLabel: player.label,
          agentColor: player.color,
          agentHarness: player.harness,
        },
      );
    }
    return isMutationEvent(ev);
  }
  if (ev.kind === "status" && ev.toolName === "thought") {
    updateSquadPlayerState(slug, player.id, { phase: "thinking", action: "Thinking" });
    return false;
  }
  return ev.kind === "status" && ev.toolName === "change";
}

function finalSquadPlayerOutcome(status: TerminalTurnStatus): { status: SquadPlayer["status"]; action: string } {
  if (status === "completed") return { status: "done", action: "Done" };
  if (status === "cancelled") return { status: "cancelled", action: "Cancelled" };
  return { status: "error", action: "Error" };
}

function stealNextSquadFrame(
  slug: string,
  worker: RunningSquadWorker,
  queueState: SquadQueueState,
  remaining: RunningSquadWorker[],
): void {
  while (queueState.queue.length > 0) {
    const nextFrame = queueState.queue.shift();
    if (!nextFrame) break;
    const launched = launchSquadWorkerForFrame(slug, queueState, worker.slot, worker.slotIndex, nextFrame, 40);
    squadPlayersByProject.update((map) => ({
      ...map,
      [slug]: (map[slug] ?? []).map((p) => (p.id === worker.player.id ? launched.player : p)),
    }));
    if (launched.worker) {
      remaining.push(launched.worker);
      return;
    }
    queueState.completedRecaps.push({
      label: launched.player.label,
      slotIndex: launched.player.slotIndex,
      frameTitle: launched.player.frameTitle,
      status: "error",
    });
  }
}

function resolveOverallSquadStatus(
  recaps: ReadonlyArray<{ status: SquadPlayer["status"] }>,
): TerminalTurnStatus {
  if (recaps.some((p) => p.status === "cancelled")) return "cancelled";
  if (recaps.some((p) => p.status === "error") && recaps.every((p) => p.status !== "done")) return "failed";
  return "completed";
}

function finalizeSquadRun(slug: string, worker: RunningSquadWorker, queueState: SquadQueueState | undefined): void {
  runningSquadByProject.delete(slug);
  pendingSquadQueueByProject.delete(slug);
  const allPlayers = squadPlayersByProject()[slug] ?? [];
  const recaps =
    queueState && queueState.completedRecaps.length > 0
      ? queueState.completedRecaps
      : allPlayers.map((p) => ({ label: p.label, slotIndex: p.slotIndex, frameTitle: p.frameTitle, status: p.status }));
  const overallStatus = resolveOverallSquadStatus(recaps);
  const slotsByLabel = new Map<string, Set<number>>();
  for (const r of recaps) {
    const set = slotsByLabel.get(r.label) ?? new Set<number>();
    set.add(r.slotIndex);
    slotsByLabel.set(r.label, set);
  }
  const recapLines = recaps.map((p) => {
    const hasDuplicateModel = (slotsByLabel.get(p.label)?.size ?? 0) > 1;
    const tag = hasDuplicateModel ? `${p.label} (P${p.slotIndex + 1})` : p.label;
    return `- **${tag}**: **${p.frameTitle}** (${p.status === "done" ? "done" : p.status})`;
  });

  batch(() => {
    updateSessionMessage(slug, worker.chatId, worker.assistantMsgId, (m) => ({
      ...m,
      content: m.content
        ? `${m.content}\n\n**Squad completed (${recaps.length} screens):**\n${recapLines.join("\n")}`
        : `**Squad completed (${recaps.length} screens across ${allPlayers.length} players):**\n${recapLines.join("\n")}`,
      turnStatus: overallStatus === "completed" ? "done" : overallStatus,
    }));
    if (overallStatus === "completed") finishAllAgentWorkForProject(slug);
    else clearAllAgentTargetsForProject(slug);
    setTurnView(slug, overallStatus, []);
    invalidateProjectCaches(slug);
    persistChatHistory(slug, true);
    dispatchPendingChatMessages(slug);
  });
}

function finishSquadWorker(worker: RunningSquadWorker, status: TerminalTurnStatus): void {
  const { slug, player } = worker;
  finishAgentFrameWork(slug, player.frameId);
  const outcome = finalSquadPlayerOutcome(status);
  updateSquadPlayerState(slug, player.id, outcome);
  syncProjectRevision(slug);

  const queueState = pendingSquadQueueByProject.get(slug);
  queueState?.completedRecaps.push({
    label: player.label,
    slotIndex: player.slotIndex,
    frameTitle: player.frameTitle,
    status: outcome.status,
  });

  const remaining = (runningSquadByProject.get(slug) ?? []).filter((w) => w !== worker);
  if (status !== "cancelled" && queueState && queueState.queue.length > 0) {
    stealNextSquadFrame(slug, worker, queueState, remaining);
  }
  if (remaining.length > 0) {
    runningSquadByProject.set(slug, remaining);
    setTurnView(slug, "running", remaining.map((w) => w.player.frameId));
  } else {
    finalizeSquadRun(slug, worker, queueState);
  }
}

async function readSquadWorkerBatch(worker: RunningSquadWorker): Promise<void> {
  const { slug, player } = worker;
  if (worker.readingBatch || !runningSquadByProject.get(slug)?.includes(worker)) return;
  clearTimeout(worker.timer);
  worker.readingBatch = true;
  let terminal = false;
  let nextDelay = 60;

  try {
    const { status, events } = await nativeAcpNextBatch(player.turnId, worker.lastEventSeq, worker.observedStatus);
    worker.observedStatus = status;
    let sawMutation = false;
    for (const ev of events) {
      if (ev.seq <= worker.lastEventSeq) continue;
      worker.lastEventSeq = ev.seq;
      if (applySquadWorkerEvent(worker, ev)) sawMutation = true;
    }
    const now = Date.now();
    if (sawMutation || now - worker.lastLiveSyncAt >= 1800) {
      worker.lastLiveSyncAt = now;
      syncProjectRevision(slug);
    }
    if (isTerminalStatus(status)) {
      terminal = true;
      finishSquadWorker(worker, status);
    }
  } catch (err) {
    nextDelay = BRIDGE_RETRY_INTERVAL_MS;
    console.warn(`Could not read Squad worker ${player.turnId}`, err);
  } finally {
    worker.readingBatch = false;
    if (!terminal && runningSquadByProject.get(slug)?.includes(worker)) {
      worker.timer = setTimeout(() => void readSquadWorkerBatch(worker), nextDelay);
    }
  }
}

function startSquadModeTurn(slug: string, session: ChatSession, acpPrompt: string, cleanDisplay: string): void {
  const project = projectBySlug(slug)?.project;
  const pageId = activePageId();
  const pageFrames = (project?.frames ?? []).filter((f) => f.page === pageId && !f.hidden);
  const mentionedIds = Array.from(
    new Set(Array.from(cleanDisplay.matchAll(/@frame:([A-Za-z0-9._-]+)/g), (m) => m[1]).filter((id): id is string => Boolean(id))),
  );
  const targetedFrames =
    mentionedIds.length > 0
      ? mentionedIds.map((id) => pageFrames.find((f) => f.id === id)).filter((f): f is NonNullable<typeof f> => Boolean(f))
      : pageFrames;
  const createNewScreens = isCreateNewScreensPrompt(cleanDisplay, mentionedIds);

  if (!createNewScreens && targetedFrames.length >= 2) {
    dispatchSquadWorkers(slug, session, acpPrompt, targetedFrames, true, undefined, cleanDisplay);
    return;
  }
  if (!createNewScreens && mentionedIds.length === 1 && targetedFrames.length === 1) {
    dispatchAcpTurn(slug, session, acpPrompt, chatAgentSelection(), undefined, cleanDisplay);
    return;
  }

  const squadSize = configuredSquadSlots().length;
  const additive = createNewScreens && pageFrames.length > 0;
  const existingIds = additive ? pageFrames.map((f) => f.id) : [];
  const leadPrompt = additive
    ? [
        acpPrompt,
        "",
        "[PARALLEL SCREEN SQUAD: Phase 1 Lead Architect (Additive)]",
        `You are the Lead Architect for a ${squadSize}-player parallel squad.`,
        `Existing frames already on this page (DO NOT overwrite, delete, or replace these): ${existingIds.join(", ")}.`,
        "1. Preserve all existing frames and their files intact. Reuse the existing _system/tokens.json and design.md.",
        "2. Create ONLY the newly requested starter frames (fresh unique frameIds, proper title, width, height, non-overlapping x/y, and structural HTML) in ONE apply_changes call.",
        "3. Stop as soon as the new starter frames are saved in manifest.json. Your parallel Squad teammates will build out each newly created frame in parallel.",
      ].join("\n")
    : [
        acpPrompt,
        "",
        "[PARALLEL SCREEN SQUAD: Phase 1 Lead Architect]",
        `You are the Lead Architect for a ${squadSize}-player parallel squad.`,
        "1. Ground in connected MCP tools or canvas references and generate any needed hero asset.",
        "2. Lock _system/tokens.json and design.md, and create starter frames for all planned screens (proper frameId, title, width, height, and structural HTML) in ONE apply_changes call. Reuse the existing starter frame (`screen-1`) for the first screen rather than leaving an extra unrelated frame.",
        "3. Stop as soon as the tokens and starter frames are saved. Your parallel Squad teammates will take over every frame until all screens are complete.",
      ].join("\n");
  const squadPlan: PendingSquadPlan = {
    prompt: acpPrompt,
    ...(additive ? { existingFrameIds: new Set(existingIds) } : {}),
  };
  dispatchAcpTurn(slug, session, leadPrompt, chatAgentSelection(), squadPlan, cleanDisplay);
}

export function startAcpTurn(slug: string, prompt: string, displayText?: string): void {
  const trimmed = prompt.trim();
  if (!trimmed || runningTurns.has(slug) || hasRunningSquad(slug)) return;
  const acpPrompt = enrichPromptWithInlineSkills(slug, trimmed).prompt;
  const cleanDisplay = (displayText ?? trimmed).trim() || trimmed;
  const session = ensureActiveSession(slug);
  if (squadModeEnabled()) {
    startSquadModeTurn(slug, session, acpPrompt, cleanDisplay);
    return;
  }
  if ((squadPlayersByProject()[slug] ?? []).length > 0) {
    squadPlayersByProject.update((map) => ({ ...map, [slug]: [] }));
  }
  dispatchAcpTurn(slug, session, acpPrompt, chatAgentSelection(), undefined, cleanDisplay);
}

function queueChatMessage(slug: string, message: PendingChatMessage): void {
  pendingChatByProject.update((map) => ({
    ...map,
    [slug]: [...(map[slug] ?? []), message].sort((a, b) => a.id - b.id),
  }));
}

function enrichPromptWithPickedElement(slug: string, prompt: string): string {
  if (!prompt.includes("@element:") || prompt.includes("<selected_element ")) return prompt;
  const picked = currentPickedElement();
  const frameId = activeFrameId();
  if (!picked || !frameId) return prompt;
  const frame = projectBySlug(slug)?.project.frames.find((f) => f.id === frameId);
  if (!frame) return prompt;
  const textSnippet = picked.text.replace(/\s+/g, " ").trim().slice(0, 140);
  const rect = `${Math.round(picked.rect.x)},${Math.round(picked.rect.y)},${Math.round(picked.rect.width)}x${Math.round(picked.rect.height)}`;
  const attr = [
    `frame="${frame.id}"`,
    `file="${frame.file}"`,
    `selector="${picked.selector.replace(/"/g, "'")}"`,
    `tag="${picked.tagName.toLowerCase()}"`,
    `rect="${rect}"`,
  ].join(" ");
  const block = textSnippet ? `<selected_element ${attr}>${textSnippet}</selected_element>` : `<selected_element ${attr} />`;
  return `${prompt}\n\n${block}`;
}

export function submitAcpChatMessage(
  slug: string,
  {
    prompt,
    text,
    displayText,
    mode,
  }: Pick<PendingChatMessage, "prompt" | "text"> & { displayText?: string; mode?: "queue" },
): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  const acpPrompt = enrichPromptWithPickedElement(slug, enrichPromptWithInlineSkills(slug, trimmed).prompt);
  const cleanDisplay = (displayText ?? trimmed).trim() || trimmed;
  const turn = runningTurns.get(slug);
  if (!turn) {
    startAcpTurn(slug, acpPrompt, cleanDisplay);
    return true;
  }

  const message: PendingChatMessage = {
    id: ++nextPendingChatId,
    chatId: ensureActiveSession(slug).id,
    prompt: acpPrompt,
    text,
    displayText: cleanDisplay,
    selection: chatAgentSelection(),
  };
  if ((mode ?? followUpMode()) === "steer" && canSteerActiveChat(slug)) {
    try {
      if (nativeAcpSteer(turn.turnId, message.id, acpPrompt)) {
        turn.steering.set(message.id, message);
        void readTurnBatch(turn);
        return true;
      }
    } catch {
    }
  }
  queueChatMessage(slug, message);
  return true;
}

export function canSteerActiveChat(slug: string): boolean {
  const turn = runningTurns.get(slug);
  return turn !== undefined && turn.chatId === activeChatSessionId(slug) && sameChatAgent(turn.agent, selectedChatAgent());
}

function settleSteering(turn: RunningTurn, id: number, injected: boolean): void {
  const message = turn.steering.get(id);
  if (!message) return;
  turn.steering.delete(id);
  if (!injected) {
    queueChatMessage(turn.slug, message);
    return;
  }
  batch(() => {
    const duration = elapsedTurnMs(turn);
    updateTurnMessage(turn, (current) => finishAssistantMessage(current, "done", duration));
    appendChatMessage(turn.slug, "user", message.text, { guidance: "steered" }, turn.chatId);
    turn.assistantMsgId = appendChatMessage(
      turn.slug,
      "assistant",
      "",
      { turnStatus: "running", startedAtMs: turn.startedAtMs, stepDurationMs: duration, agent: turn.agent },
      turn.chatId,
    );
    activeTurnElapsedByProject.update((prev) => ({ ...prev, [turn.slug]: { msgId: turn.assistantMsgId, ms: duration } }));
    turn.hasRunningThoughtOrPhase = false;
    turn.thoughtSegment = 0;
    turn.thoughtRawByStep.clear();
  });
  persistChatHistory(turn.slug);
}

function dispatchPendingChatMessages(slug: string): void {
  while (!runningTurns.has(slug)) {
    const [next, ...remaining] = pendingChatByProject()[slug] ?? [];
    if (!next) return;
    pendingChatByProject.update((map) => ({ ...map, [slug]: remaining }));
    const session = chatSessionsByProject()[slug]?.find((entry) => entry.id === next.chatId);
    if (session) {
      dispatchAcpTurn(slug, session, next.prompt, next.selection, undefined, next.displayText ?? next.text);
    }
  }
}

function dispatchAcpTurn(
  slug: string, session: ChatSession, prompt: string, selection: ChatAgentSelection,
  pendingSquadPlan?: PendingSquadPlan, displayText?: string,
): void {
  const chatId = session.id;
  const { agent, model, effort } = selection;
  let currentSession = chatSessionsByProject()[slug]?.find((s) => s.id === chatId) ?? session;
  if (currentSession.autoCompactPending && autoCompactEnabled()) {
    runSessionCompaction(slug, currentSession, "auto");
    currentSession = chatSessionsByProject()[slug]?.find((s) => s.id === chatId) ?? currentSession;
  }

  const from = previousChatAgent(currentSession.messages);
  const handoff = from && !sameChatAgent(from, agent) ? { from, to: agent } : undefined;
  const messageEffort = normalizeEffort(effort);
  const displayPrompt = displayText ?? pendingSquadPlan?.prompt ?? prompt;
  const needsRestart = Boolean(currentSession.pendingSessionRestart) || (from !== undefined && from.harness !== agent.harness);
  const handoffSummary = currentSession.compactionSummary?.trim() || null;

  let handle: ReturnType<typeof nativeAcpStartTurn>;
  try {
    handle = nativeAcpStartTurn({
      slug, harness: agent.harness, prompt, autoApprove: autoApprove(), chatId,
      options: {
        model,
        effort,
        transcript: recentChatTranscript(currentSession.messages, currentSession.compactedUpToMessageId),
        handoffSummary,
        restartSession: needsRestart,
      },
    });
  } catch (err) {
    appendChatMessage(slug, "user", displayPrompt, { reasoningEffort: messageEffort }, chatId);
    setTurnView(slug, "failed", []);
    appendChatMessage(slug, "system", `ACP turn error: ${String(err)}`, undefined, chatId);
    persistChatHistory(slug, true);
    return;
  }

  batch(() => {
    if (currentSession.pendingSessionRestart || currentSession.autoCompactPending) {
      mapProjectSessions(slug, (s) =>
        s.id !== chatId ? s : { ...s, pendingSessionRestart: false, autoCompactPending: false },
      );
    }
    updateSessionAgent(slug, chatId, agent, effort);
    appendChatMessage(slug, "user", displayPrompt, { reasoningEffort: messageEffort, handoff }, chatId);
    const startedAtMs = Date.now();
    const assistantMsgId = appendChatMessage(slug, "assistant", "", {
      turnStatus: "running", startedAtMs, stepDurationMs: 0, agent,
    }, chatId);
    const turn: RunningTurn = {
      slug, chatId, turnId: handle.turnId, assistantMsgId, agent, startedAtMs,
      steering: new Map(), lastEventSeq: 0, thoughtSegment: 0, thoughtRawByStep: new Map(),
      pendingText: "", liveText: "", hasRunningThoughtOrPhase: false, textFlushTimer: undefined, lastLiveSyncAt: Date.now(),
      knownFrameIds: new Set((projectBySlug(slug)?.project.frames ?? []).map((f) => f.id)),
      pendingSquadPlan, observedStatus: handle.status, readingBatch: false,
      timer: setTimeout(() => void readTurnBatch(turn), 0),
      elapsedTimer: setInterval(() => {
        const stepDurationMs = Math.floor(elapsedTurnMs(turn) / 1000) * 1000;
        activeTurnElapsedByProject.update((prev) => {
          const cur = prev[slug];
          return cur && cur.msgId === turn.assistantMsgId && cur.ms === stepDurationMs
            ? prev
            : { ...prev, [slug]: { msgId: turn.assistantMsgId, ms: stepDurationMs } };
        });
      }, 1000),
    };
    runningTurns.set(slug, turn);

    const initialFrameIds = extractMentionedFrameIds(displayPrompt, projectBySlug(slug)?.project.frames ?? []);
    const activeId = activeFrameId();
    if (initialFrameIds.length === 0 && activeId) initialFrameIds.push(activeId);
    const initialAttribution: TargetAttribution = {
      agentId: "primary-agent",
      agentLabel: resolveCompactAgentLabel(agent.harness, agent.label || agent.modelId),
      agentHarness: agent.harness,
    };
    for (const id of initialFrameIds) {
      snapshotAgentBeforeLayers(slug, id, layersForFrame(slug, id));
      primeAgentTargetsFromText(slug, id, displayPrompt, initialAttribution, true);
    }
    setTurnView(slug, handle.status, initialFrameIds);
    syncHistoryFlags(slug);
  });
  persistChatHistory(slug);
}

function resolveToolStepStatus(ev: AcpTurnEvent): AgentActivityStep["status"] {
  const raw = (ev.toolStatus ?? "").toLowerCase();
  if (raw === "error" || raw === "failed" || ev.message.includes("(error)") || ev.message.includes("(failed)")) return "error";
  if (raw === "running" || raw === "pending" || raw === "in_progress" || ev.message.includes("(running)")) return "running";
  return "done";
}

function resolveToolStepMeta(ev: AcpTurnEvent, rawLabel: string): string | undefined {
  if (ev.meta && ev.meta !== rawLabel) return ev.meta;
  return !ev.toolId && ev.message && ev.message !== rawLabel ? ev.message.slice(0, 80) : undefined;
}

function primeToolTargets(
  turn: RunningTurn,
  rawLabel: string,
  meta: string | undefined,
  ev: AcpTurnEvent,
  toolText: string,
): void {
  const { slug, agent } = turn;
  const touchedFrame = matchFrameInText(projectBySlug(slug)?.project.frames ?? [], toolText);
  if (touchedFrame) focusWorkingFrame(slug, touchedFrame.id);
  const toolActivity = classifyCanvasActivity(rawLabel, meta, ev.toolKind ?? undefined);
  if (toolActivity.phase !== "writing" && toolActivity.phase !== "reviewing") return;
  const targetFrameId = touchedFrame?.id ?? activeWorkingFrameIds(slug)[0];
  if (targetFrameId) {
    primeAgentTargetsFromText(slug, targetFrameId, toolText, {
      agentId: "primary-agent",
      agentLabel: resolveCompactAgentLabel(agent.harness, agent.label || agent.modelId),
      agentHarness: agent.harness,
    });
  }
}

function handleTurnToolEvent(turn: RunningTurn, ev: AcpTurnEvent): void {
  completeRunningThoughtAndPhaseSteps(turn);
  const rawLabel = (ev.toolName ?? ev.message ?? "Step").trim() || "Step";
  const meta = resolveToolStepMeta(ev, rawLabel);
  primeToolTargets(turn, rawLabel, meta, ev, `${ev.meta ?? ""} ${ev.toolName ?? ""} ${ev.message} ${(ev.detail ?? "").slice(0, 4000)}`);
  const detail = ev.detail?.trim() || undefined;
  upsertActivityStep(turn, {
    id: ev.toolId || `step-${ev.seq}`, label: rawLabel,
    ...(ev.toolKind ? { kind: ev.toolKind } : {}), ...(meta ? { meta } : {}), ...(detail ? { detail } : {}),
    status: resolveToolStepStatus(ev), ts: elapsedTurnMs(turn),
  });
}

function parseCompactionMeta(raw: string | null | undefined): { beforeTokens?: number; afterTokens?: number } {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const before = typeof parsed.beforeTokens === "number" && Number.isFinite(parsed.beforeTokens)
      ? parsed.beforeTokens
      : undefined;
    const after = typeof parsed.afterTokens === "number" && Number.isFinite(parsed.afterTokens)
      ? parsed.afterTokens
      : undefined;
    return { ...(before !== undefined ? { beforeTokens: before } : {}), ...(after !== undefined ? { afterTokens: after } : {}) };
  } catch {
    return {};
  }
}

function recordCompletedNativeCompaction(
  turn: RunningTurn,
  meta: { beforeTokens?: number; afterTokens?: number },
  summary: string | undefined,
): void {
  turn.nativelyCompacted = true;
  upsertActivityStep(turn, {
    id: "compaction",
    label: "Compacted context",
    kind: "compaction",
    status: "done",
    ts: elapsedTurnMs(turn),
  });
  const session = chatSessionsByProject()[turn.slug]?.find((s) => s.id === turn.chatId);
  const snapBefore = session
    ? deriveSessionContextSnapshot(session.messages, session.agent?.modelId ?? turn.agent.modelId, session.compactedUpToMessageId).usedTokens
    : 0;
  const beforeTokens = meta.beforeTokens ?? (snapBefore > 0 ? snapBefore : undefined);
  const compaction: ChatCompaction = {
    id: `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    mode: "native",
    ...(beforeTokens !== undefined && beforeTokens > 0 ? { beforeTokens } : {}),
    ...(meta.afterTokens !== undefined && meta.afterTokens > 0 ? { afterTokens: meta.afterTokens } : {}),
    ...(summary ? { summary } : {}),
  };
  const dividerMsgId = appendChatMessage(turn.slug, "system", "", { compaction }, turn.chatId);
  mapProjectSessions(turn.slug, (s) =>
    s.id !== turn.chatId
      ? s
      : {
          ...s,
          ...(summary ? { compactionSummary: summary } : {}),
          compactedUpToMessageId: dividerMsgId,
          autoCompactPending: false,
        },
  );
  persistChatHistory(turn.slug);
}

function handleNativeCompactionEvent(turn: RunningTurn, ev: AcpTurnEvent): void {
  const status = (ev.toolStatus ?? ev.message ?? "").trim().toLowerCase();
  const meta = parseCompactionMeta(ev.meta);
  const summary = ev.detail?.trim() || undefined;

  if (status === "in_progress" || status === "running" || status === "started") {
    setSessionCompacting(turn.slug, true);
    upsertActivityStep(turn, {
      id: "compaction",
      label: "Compacting context…",
      kind: "compaction",
      status: "running",
      ts: elapsedTurnMs(turn),
    });
    return;
  }

  setSessionCompacting(turn.slug, false);
  if (status === "completed") {
    recordCompletedNativeCompaction(turn, meta, summary);
    return;
  }

  upsertActivityStep(turn, {
    id: "compaction",
    label: status === "failed" ? "Compaction failed" : "Compaction cancelled",
    kind: "compaction",
    status: status === "failed" ? "error" : "done",
    ...(summary ? { detail: summary } : {}),
    ts: elapsedTurnMs(turn),
  });
}

function handleTurnStatusEvent(turn: RunningTurn, ev: AcpTurnEvent): void {
  const statusKind = ev.toolName ?? "";
  switch (statusKind) {
    case "phase":
      completeRunningThoughtAndPhaseSteps(turn);
      turn.hasRunningThoughtOrPhase = true;
      upsertActivityStep(turn, { id: `phase-${ev.seq}`, label: ev.message.trim() || "Working", kind: "phase", status: "running", ts: elapsedTurnMs(turn) });
      return;
    case "thought": appendThoughtChunk(turn, ev.message); return;
    case "usage": mergeActivityUsage(turn, parseUsagePayload(ev.message)); return;
    case "compaction": handleNativeCompactionEvent(turn, ev); return;
    case "steerInjected":
    case "steerDeferred": settleSteering(turn, Number(ev.message), statusKind === "steerInjected"); return;
    case "checkpoint": updateTurnMessage(turn, (m) => ({ ...m, turnCheckpointId: turn.turnId })); return;
    case "change": appendTurnChange(turn, ev.message.replace(/^\[change\]\s*/, "")); return;
    default: return;
  }
}

function handleTurnPermissionEvent(slug: string, turnId: string, ev: AcpTurnEvent): void {
  if (!ev.permissionId) return;
  const card: PendingPermissionCard = { turnId, permissionId: ev.permissionId, toolName: ev.toolName ?? "write", message: ev.message };
  pendingPermissionsByProject.update((map) => {
    const existing = map[slug] ?? [];
    return existing.some((p) => p.permissionId === card.permissionId) ? map : { ...map, [slug]: [...existing, card] };
  });
}

function handleTurnErrorEvent(turn: RunningTurn, ev: AcpTurnEvent): void {
  const cleanError = ev.message.replace(ANSI_ESCAPE_RE, "").trim();
  if (!cleanError) return;
  upsertActivityStep(turn, { id: `err-${ev.seq}`, label: "Error", meta: cleanError.slice(0, 64), detail: cleanError, status: "error" });
  const session = chatSessionsByProject()[turn.slug]?.find((s) => s.id === turn.chatId);
  const assistantMsg = session?.messages.find((m) => m.id === turn.assistantMsgId);
  const lastMsg = session?.messages[session.messages.length - 1];
  const alreadyShown =
    (assistantMsg !== undefined && assistantAlreadyShowsError(assistantMsg.content, cleanError)) ||
    (lastMsg?.role === "system" && assistantAlreadyShowsError(lastMsg.content, cleanError));
  if (!alreadyShown) {
    appendChatMessage(turn.slug, "system", `Error: ${cleanError}`, undefined, turn.chatId);
  }
}

function processTurnEvent(turn: RunningTurn, ev: AcpTurnEvent): boolean {
  const sawMutation = isMutationEvent(ev);
  turn.lastEventSeq = ev.seq;
  if (ev.kind === "text") {
    queueAssistantText(turn, ev.message);
    return sawMutation;
  }
  commitStreamingText(turn);
  if (ev.cardsJson) {
    const cards = parseMcpCardsPayload(ev.cardsJson);
    if (cards.length > 0) appendMcpCards(turn, cards);
  }
  if (ev.kind === "tool") handleTurnToolEvent(turn, ev);
  else if (ev.kind === "status") handleTurnStatusEvent(turn, ev);
  else if (ev.kind === "question" && ev.question) {
    const question = ev.question;
    questionsByProject.update((map) => ({ ...map, [turn.slug]: { turnId: turn.turnId, question } }));
    if (activeProjectSlug() === turn.slug) openChatDrawer();
  } else if (ev.kind === "permissionRequest") handleTurnPermissionEvent(turn.slug, turn.turnId, ev);
  else if (ev.kind === "error") handleTurnErrorEvent(turn, ev);
  return sawMutation;
}

function notifyTurnTerminalListeners(turnId: string, status: TerminalTurnStatus, label: string): void {
  const listeners = turnTerminalListeners.get(turnId);
  if (!listeners) return;
  turnTerminalListeners.delete(turnId);
  for (const listener of listeners) {
    try {
      listener(status, label);
    } catch {
      // Listener failures must not interrupt turn cleanup.
    }
  }
}

function tryFanOutSquadPhaseTwo(turn: RunningTurn): boolean {
  const plan = turn.pendingSquadPlan;
  if (!plan) return false;
  syncProjectRevision(turn.slug);
  const updatedFrames = (projectBySlug(turn.slug)?.project.frames ?? []).filter(
    (f) => f.page === activePageId() && !f.hidden,
  );
  const sess = chatSessionsByProject()[turn.slug]?.find((s) => s.id === turn.chatId);
  if (!sess) return false;
  const assistantMsg = sess.messages.find((m) => m.id === turn.assistantMsgId);
  if (assistantMsg && isErrorOnlyAssistantText(assistantMsg.content)) return false;

  const targetFrames = plan.existingFrameIds
    ? updatedFrames.filter((f) => !plan.existingFrameIds?.has(f.id))
    : updatedFrames;
  const minFrames = plan.existingFrameIds ? 1 : 2;
  if (targetFrames.length < minFrames) return false;
  dispatchSquadWorkers(turn.slug, sess, plan.prompt, targetFrames, false, turn.assistantMsgId);
  return true;
}

function maybeMarkAutoCompactPending(slug: string, chatId: string, fallbackModelId: string): void {
  if (!autoCompactEnabled()) return;
  const session = chatSessionsByProject()[slug]?.find((s) => s.id === chatId);
  if (!session || session.autoCompactPending) return;
  const snapshot = deriveSessionContextSnapshot(
    session.messages,
    session.agent?.modelId ?? fallbackModelId,
    session.compactedUpToMessageId,
  );
  if (snapshot.usedTokens >= snapshot.autoCompactThresholdTokens) {
    mapProjectSessions(slug, (s) => (s.id === chatId ? { ...s, autoCompactPending: true } : s));
  }
}

function finalizeTurn(turn: RunningTurn, status: TerminalTurnStatus): void {
  const { slug } = turn;
  if (turn.textFlushTimer !== undefined) {
    clearTimeout(turn.textFlushTimer);
    turn.textFlushTimer = undefined;
  }
  clearInterval(turn.elapsedTimer);
  runningTurns.delete(slug);

  batch(() => {
    commitStreamingText(turn);
    setSessionCompacting(slug, false);
    updateTurnMessage(turn, (message) =>
      finishAssistantMessage(message, status === "completed" ? "done" : status, elapsedTurnMs(turn)),
    );
    if (status === "completed" && !turn.nativelyCompacted) {
      maybeMarkAutoCompactPending(slug, turn.chatId, turn.agent.modelId);
    }
    for (const message of turn.steering.values()) {
      appendChatMessage(slug, "user", message.text, { guidance: "unconfirmed" }, turn.chatId);
    }
    turn.steering.clear();
    if (status === "cancelled") appendChatMessage(slug, "system", "Turn cancelled", undefined, turn.chatId);
    pendingPermissionsByProject.update((map) => ({ ...map, [slug]: [] }));
    questionsByProject.update((map) => ({ ...map, [slug]: undefined }));
    activeTurnElapsedByProject.update((prev) => {
      if (!(slug in prev)) return prev;
      const next = { ...prev };
      delete next[slug];
      return next;
    });
    if (status === "completed") finishAllAgentWorkForProject(slug);
    else clearAllAgentTargetsForProject(slug);
    setTurnView(slug, status, []);
    persistChatHistory(slug, true);
    invalidateProjectCaches(slug);
    const currentSlug = activeProjectSlug();
    if (currentSlug && currentSlug !== slug) syncHistoryFlags(currentSlug);
  });

  notifyTurnTerminalListeners(turn.turnId, status, turn.agent.label);
  if (status === "completed" && tryFanOutSquadPhaseTwo(turn)) return;
  dispatchPendingChatMessages(slug);
}

function syncLiveFramesForTurn(turn: RunningTurn): void {
  syncProjectRevision(turn.slug);
  let newestAdded: string | null = null;
  for (const frame of projectBySlug(turn.slug)?.project.frames ?? []) {
    if (!turn.knownFrameIds.has(frame.id)) {
      turn.knownFrameIds.add(frame.id);
      newestAdded = frame.id;
    }
  }
  if (newestAdded) focusWorkingFrame(turn.slug, newestAdded);
}

async function readTurnBatch(turn: RunningTurn): Promise<void> {
  const { slug, turnId } = turn;
  if (turn.readingBatch || runningTurns.get(slug) !== turn) return;
  clearTimeout(turn.timer);
  turn.readingBatch = true;
  let terminal = false;
  let nextDelay = STREAM_BATCH_INTERVAL_MS;
  const prevStatus = turn.observedStatus;

  try {
    const { status, events } = await nativeAcpNextBatch(turnId, turn.lastEventSeq, turn.observedStatus);
    turn.observedStatus = status;
    let sawNewEvent = false;
    let sawMutation = false;

    batch(() => {
      for (const ev of events) {
        if (ev.seq <= turn.lastEventSeq) continue;
        sawNewEvent = true;
        if (processTurnEvent(turn, ev)) sawMutation = true;
      }
      if (isTerminalStatus(status)) commitStreamingText(turn);
    });

    if (isTerminalStatus(status)) {
      terminal = true;
      finalizeTurn(turn, status);
      return;
    }

    if (activeAcpTurnStatus(slug) !== status) setTurnView(slug, status);
    if (!sawNewEvent && status === prevStatus) nextDelay = IDLE_BATCH_INTERVAL_MS;
    const now = Date.now();
    if (sawMutation || now - turn.lastLiveSyncAt >= 1500) {
      turn.lastLiveSyncAt = now;
      syncLiveFramesForTurn(turn);
    }
  } catch (err) {
    nextDelay = BRIDGE_RETRY_INTERVAL_MS;
    console.warn(`Could not read ACP turn ${turnId}`, err);
  } finally {
    turn.readingBatch = false;
    if (!terminal && runningTurns.get(slug) === turn) {
      turn.timer = setTimeout(() => void readTurnBatch(turn), nextDelay);
    }
  }
}

export function respondAcpQuestion(slug: string, questionId: string, response: QuestionResponse): void {
  const turn = runningTurns.get(slug);
  const pending = questionsByProject()[slug];
  if (!turn || pending?.turnId !== turn.turnId || pending.question.id !== questionId) {
    throw new Error("This question is no longer open.");
  }
  nativeAcpRespondQuestion(turn.turnId, questionId, response);
  questionsByProject.update((map) => ({ ...map, [slug]: undefined }));
  void readTurnBatch(turn);
}

export function respondAcpPermission(slug: string, permissionId: string, decision: PermissionDecision): void {
  const turn = runningTurns.get(slug);
  if (!turn) return;
  try {
    nativeAcpRespondPermission(turn.turnId, permissionId, decision);
    pendingPermissionsByProject.update((map) => ({
      ...map,
      [slug]: (map[slug] ?? []).filter((p) => p.permissionId !== permissionId),
    }));
    void readTurnBatch(turn);
  } catch (err) {
    appendChatMessage(slug, "system", `Permission response error: ${String(err)}`, undefined, turn.chatId);
  }
}

export function cancelActiveTurn(slug: string): void {
  clearAllAgentTargetsForProject(slug);
  const turn = runningTurns.get(slug);
  if (turn) {
    try {
      nativeAcpCancelTurn(turn.turnId);
      void readTurnBatch(turn);
    } catch (err) {
      appendChatMessage(slug, "system", `Cancel error: ${String(err)}`, undefined, turn.chatId);
    }
  }
  pendingSquadQueueByProject.delete(slug);
  for (const worker of runningSquadByProject.get(slug) ?? []) {
    try {
      nativeAcpCancelTurn(worker.player.turnId);
      void readSquadWorkerBatch(worker);
    } catch {
    }
  }
}

const raceListFingerprint = (list: readonly RaceSession[]): string => JSON.stringify(list);

function setCachedRaces(slug: string, list: RaceSession[]): void {
  racesReadCache.set(slug, list);
  racesFingerprintByProject.set(slug, raceListFingerprint(list));
  racesByProject.update((m) => ({ ...m, [slug]: list }));
}

export function racesForProject(slug: string): RaceSession[] {
  const cached = racesByProject()[slug] ?? racesReadCache.get(slug);
  if (cached !== undefined) return cached;
  try {
    const list = nativeRaceList(slug);
    const resolved = Array.isArray(list) ? list : [];
    racesReadCache.set(slug, resolved);
    racesFingerprintByProject.set(slug, raceListFingerprint(resolved));
    return resolved;
  } catch {
    racesReadCache.set(slug, []);
    racesFingerprintByProject.set(slug, "[]");
    return [];
  }
}

export function resolveRacePageId(
  race: Pick<RaceSession, "targetPageId" | "targetFrameId" | "targetFile">,
  frames: readonly Pick<DesignFrame, "id" | "file" | "page">[],
  defaultPageId: string,
): string {
  const explicit = race.targetPageId?.trim();
  if (explicit) return explicit;
  if (race.targetFrameId) {
    const byId = frames.find((f) => f.id === race.targetFrameId);
    if (byId?.page) return byId.page;
  }
  if (race.targetFile) {
    const byFile = frames.find((f) => f.file === race.targetFile);
    if (byFile?.page) return byFile.page;
  }
  return defaultPageId;
}

export function raceBelongsToPage(slug: string, race: RaceSession, pageId?: string): boolean {
  const project = projectBySlug(slug)?.project;
  const frames = project?.frames ?? [];
  const defaultPageId = project?.pages[0]?.id ?? "page-1";
  const resolvedPage = pageId || activePageId() || defaultPageId;
  return resolveRacePageId(race, frames, defaultPageId) === resolvedPage;
}

export function racesForPage(slug: string, pageId?: string): RaceSession[] {
  return racesForProject(slug).filter((race) => raceBelongsToPage(slug, race, pageId));
}

export const isRaceRunning = (session: RaceSession): boolean =>
  session.status === "running" || session.candidates.some((candidate) => candidate.status === "running");

export const canPromoteRaceCandidate = (session: RaceSession, candidate: RaceCandidate): boolean =>
  session.status !== "discarded" &&
  !isRaceRunning(session) &&
  session.winnerCandidateId !== candidate.candidateId &&
  (candidate.status === "ready" ||
    candidate.status === "completed" ||
    (session.status === "promoted" && candidate.status === "discarded"));

export function refreshRacesForProject(slug: string): void {
  try {
    const list = nativeRaceList(slug);
    if (!Array.isArray(list)) return;
    const nextFp = raceListFingerprint(list);
    const prevList = racesByProject()[slug] ?? racesReadCache.get(slug);
    const prevFp = racesFingerprintByProject.get(slug) ?? (prevList ? raceListFingerprint(prevList) : undefined);
    if (prevFp === nextFp) return;
    const finished = prevList?.some(
      (race) => isRaceRunning(race) && list.some((next) => next.raceId === race.raceId && next.status === "completed"),
    );
    setCachedRaces(slug, list);
    if (finished) showToast("Race finished");
  } catch {
  }
}

export async function startRaceSlotsForProject(
  slug: string,
  prompt: string,
  slots: RaceSlotInput[],
  blindMode = false,
): Promise<RaceSession | null> {
  try {
    let session = await nativeRaceStartSlots(slug, prompt, slots);
    if (!session?.raceId) throw new Error("Could not start the race.");
    if (blindMode) {
      try {
        session = nativeRaceSetBlindMode(slug, session.raceId, true, false);
      } catch {
      }
    }
    setCachedRaces(slug, [session, ...racesForProject(slug).filter((race) => race.raceId !== session.raceId)]);
    return session;
  } catch (err) {
    showToast(String(err), "error");
    return null;
  }
}

export async function startAndRunRaceSlotsForProject(
  slug: string,
  prompt: string,
  slots: RaceSlotInput[],
  blindMode = false,
): Promise<string | null> {
  const session = await startRaceSlotsForProject(slug, prompt, slots, blindMode);
  if (!session?.raceId) return null;
  await runRaceCandidatesForProject(slug, session.raceId);
  return session.raceId;
}

export function setRaceBlindModeForProject(
  slug: string,
  raceId: string,
  blindMode: boolean,
  blindRevealed = false,
): void {
  try {
    const updated = nativeRaceSetBlindMode(slug, raceId, blindMode, blindRevealed);
    if (updated?.raceId) {
      setCachedRaces(slug, racesForProject(slug).map((r) => (r.raceId === raceId ? updated : r)));
      return;
    }
  } catch {
  }
  setCachedRaces(
    slug,
    racesForProject(slug).map((r) =>
      r.raceId === raceId
        ? { ...r, blindMode, blindRevealed: blindMode ? blindRevealed : false }
        : r,
    ),
  );
}

export async function exportRaceCardForProject(
  slug: string,
  raceId: string,
  theme: "light" | "dark",
): Promise<string | null> {
  try {
    const outPath = await nativeRaceExportCard(slug, raceId, theme);
    if (!outPath) throw new Error("Could not export the race card.");
    try {
      void Clipboard.writeText(outPath);
    } catch {
    }
    const filename = basenamePath(outPath) || "race-card.png";
    showToast(`Saved ${filename} (path copied)`);
    return outPath;
  } catch (err) {
    showToast(String(err), "error");
    return null;
  }
}

export async function runRaceCandidatesForProject(slug: string, raceId: string): Promise<void> {
  try {
    const updated = await nativeRaceRunCandidates(slug, raceId, autoApprove());
    if (!updated?.raceId) throw new Error("Could not run the race candidates.");
    setCachedRaces(slug, racesForProject(slug).map((r) => (r.raceId === raceId ? updated : r)));
  } catch (err) {
    showToast(String(err), "error");
  }
}

export async function promoteRaceWinnerForProject(slug: string, raceId: string, candidateId: string): Promise<boolean> {
  try {
    const updated = await nativeRacePromoteWinner(slug, raceId, candidateId);
    if (!updated?.raceId) throw new Error("Could not promote the candidate.");
    batch(() => {
      setCachedRaces(slug, racesForProject(slug).map((r) => (r.raceId === raceId ? updated : r)));
      invalidateProjectCaches(slug);
      setSaveStatus("Promoted");
    });
    return true;
  } catch (err) {
    showToast(String(err), "error");
    return false;
  }
}

export const isRaceArchived = (slug: string, raceId: string): boolean =>
  (archivedRaceIdsByProject()[slug] ?? []).includes(raceId);

export function archiveRaceForProject(slug: string, raceId: string): void {
  archivedRaceIdsByProject.update((m) => {
    const current = m[slug] ?? [];
    return current.includes(raceId) ? m : { ...m, [slug]: [...current, raceId] };
  });
}

export function restoreRaceForProject(slug: string, raceId: string): void {
  archivedRaceIdsByProject.update((m) => {
    const current = m[slug] ?? [];
    return current.includes(raceId) ? { ...m, [slug]: current.filter((id) => id !== raceId) } : m;
  });
}

export function moveRaceOnCanvas(slug: string, raceId: string, x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const rx = Math.round(x);
  const ry = Math.round(y);
  setCachedRaces(slug, racesForProject(slug).map((s) => (s.raceId === raceId ? { ...s, canvasX: rx, canvasY: ry } : s)));
  try {
    nativeRaceMove(slug, raceId, rx, ry);
  } catch {
  }
}

export async function discardRaceForProject(slug: string, raceId: string): Promise<void> {
  try {
    await nativeRaceDiscard(slug, raceId);
    restoreRaceForProject(slug, raceId);
    setCachedRaces(slug, racesForProject(slug).filter((r) => r.raceId !== raceId));
  } catch (err) {
    showToast(String(err), "error");
  }
}
