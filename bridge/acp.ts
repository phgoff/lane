import type { ChatAgent, ChatCompaction, ChatHandoff, ChatMessage, ChatSession, McpSearchCard } from "../types";
import type { CustomAcpHarness } from "./core";
import {
  type AcpConfigChoice,
  type AcpChatOptions,
  type AcpEventKind,
  type AcpHarnessCatalog,
  type AcpQuestion,
  type QuestionField,
  type AcpHarnessInfo as NativeAcpHarnessInfo,
  type AcpTurnEvent,
  type AcpTurnHandle,
  type AcpTurnStatus,
  type CachedAcpCatalog,
  DesignCore,
  type PermissionDecision,
} from "lane/core";

export type {
  AcpConfigChoice,
  AcpEventKind,
  AcpHarnessCatalog,
  AcpTurnEvent,
  AcpQuestion,
  QuestionField,
  AcpTurnHandle,
  AcpTurnStatus,
  CachedAcpCatalog,
  PermissionDecision,
};

export type AcpHarnessInfo = NativeAcpHarnessInfo & Pick<CustomAcpHarness, "icon" | "modelPrefix">;
export type AcpHarness = AcpHarnessInfo["id"];

export function nativeAcpListHarnesses(): AcpHarnessInfo[] {
  return DesignCore.acpListHarnesses();
}

export function nativeAcpProbeHarness(
  slug: string,
  harness: AcpHarness,
): AcpHarnessCatalog {
  return DesignCore.acpProbeHarness(slug, harness);
}

export function nativeAcpReadCatalogCache(): CachedAcpCatalog[] {
  return typeof DesignCore.acpReadCatalogCache === "function"
    ? DesignCore.acpReadCatalogCache()
    : [];
}

export function nativeAcpRefreshHarness(
  slug: string,
  harness: AcpHarness,
): AcpHarnessCatalog {
  return typeof DesignCore.acpRefreshHarness === "function"
    ? DesignCore.acpRefreshHarness(slug, harness)
    : DesignCore.acpProbeHarness(slug, harness);
}

export function nativeToggleFavoriteModel(key: string): string[] | null {
  return typeof DesignCore.toggleFavoriteModel === "function"
    ? DesignCore.toggleFavoriteModel(key)
    : null;
}

export function nativeSetLastChatSelection(
  harness: string,
  model: string,
  effort: string,
): boolean {
  return typeof DesignCore.setLastChatSelection === "function"
    ? DesignCore.setLastChatSelection(harness, model, effort)
    : false;
}

export interface AcpStartTurnOptions extends AcpChatOptions {
  handoffSummary?: string | null;
}

export function nativeAcpStartTurn(input: {
  slug: string;
  harness: AcpHarness;
  prompt: string;
  autoApprove: boolean;
  chatId: string;
  options: AcpStartTurnOptions;
}): AcpTurnHandle {
  return DesignCore.acpStartTurn(
    input.slug, input.harness, input.prompt, input.autoApprove,
    input.chatId, input.options,
  );
}

export interface ChatHistory {
  sessions: ChatSession[];
  activeSessionId: string | null;
}

function isChatAgent(value: unknown): value is ChatAgent {
  return typeof value === "object" && value !== null
    && "harness" in value && typeof value.harness === "string"
    && "modelId" in value && typeof value.modelId === "string"
    && "label" in value && typeof value.label === "string";
}

function isChatHandoff(value: unknown): value is ChatHandoff {
  return typeof value === "object" && value !== null
    && "from" in value && isChatAgent(value.from)
    && "to" in value && isChatAgent(value.to);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isChatCompaction(value: unknown): value is ChatCompaction {
  if (typeof value !== "object" || value === null) return false;
  if (!("id" in value) || typeof value.id !== "string") return false;
  if (!("mode" in value) || (value.mode !== "auto" && value.mode !== "manual" && value.mode !== "native")) {
    return false;
  }
  return (!("beforeTokens" in value) || isOptionalNumber(value.beforeTokens))
    && (!("afterTokens" in value) || isOptionalNumber(value.afterTokens))
    && (!("summary" in value) || isOptionalString(value.summary))
    && (!("focus" in value) || isOptionalString(value.focus));
}

function hasValidMcpCardDetails(value: object): boolean {
  return (!("summary" in value) || isOptionalString(value.summary))
    && (!("platform" in value) || isOptionalString(value.platform))
    && (!("theme" in value) || isOptionalString(value.theme))
    && (!("referenceId" in value) || isOptionalString(value.referenceId))
    && (!("filePath" in value) || isOptionalString(value.filePath));
}

function isMcpSearchCard(value: unknown): value is McpSearchCard {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string"
    && "title" in value && typeof value.title === "string"
    && (!("app" in value) || isOptionalString(value.app))
    && (!("pattern" in value) || isOptionalString(value.pattern))
    && (!("thumbnailUrl" in value) || isOptionalString(value.thumbnailUrl))
    && hasValidMcpCardDetails(value);
}

function hasValidChatMessageExtras(value: object): boolean {
  const validAgent = !("agent" in value) || value.agent === undefined || isChatAgent(value.agent);
  const validHandoff = !("handoff" in value) || value.handoff === undefined || isChatHandoff(value.handoff);
  const validCompaction =
    !("compaction" in value) || value.compaction === undefined || isChatCompaction(value.compaction);
  const validCards =
    !("mcpCards" in value)
    || value.mcpCards === undefined
    || (Array.isArray(value.mcpCards) && value.mcpCards.every(isMcpSearchCard));
  return validAgent && validHandoff && validCompaction && validCards;
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (typeof value !== "object" || value === null) return false;
  const hasCore = "id" in value && typeof value.id === "string"
    && "role" in value && (value.role === "user" || value.role === "assistant" || value.role === "system")
    && "content" in value && typeof value.content === "string"
    && "createdAt" in value && typeof value.createdAt === "string";
  return hasCore && hasValidChatMessageExtras(value);
}

function hasValidChatSessionCore(value: object): boolean {
  return "id" in value && typeof value.id === "string"
    && "title" in value && typeof value.title === "string"
    && "createdAt" in value && typeof value.createdAt === "string"
    && "updatedAt" in value && typeof value.updatedAt === "string"
    && "archived" in value && typeof value.archived === "boolean";
}

function hasValidChatSessionCompaction(value: object): boolean {
  return (!("compactionSummary" in value) || isOptionalString(value.compactionSummary))
    && (!("compactedUpToMessageId" in value) || isOptionalString(value.compactedUpToMessageId))
    && (!("pendingSessionRestart" in value) || isOptionalBoolean(value.pendingSessionRestart))
    && (!("autoCompactPending" in value) || isOptionalBoolean(value.autoCompactPending));
}

function isChatSession(value: unknown): value is ChatSession {
  if (typeof value !== "object" || value === null || !hasValidChatSessionCore(value)) return false;
  if (!("messages" in value) || !Array.isArray(value.messages) || !value.messages.every(isChatMessage)) {
    return false;
  }
  const validAgent = !("agent" in value) || value.agent === undefined || isChatAgent(value.agent);
  const validEffort = !("reasoningEffort" in value) || isOptionalString(value.reasoningEffort);
  return validAgent && validEffort && hasValidChatSessionCompaction(value);
}

export function nativeLoadChatHistory(slug: string): ChatHistory | null {
  const raw = DesignCore.loadChatHistory(slug);
  if (raw === null || raw === undefined) return null;
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null
    || !("sessions" in value) || !Array.isArray(value.sessions) || !value.sessions.every(isChatSession)
    || !("activeSessionId" in value) || (value.activeSessionId !== null && typeof value.activeSessionId !== "string")) {
    throw new Error("Invalid chat history");
  }
  return { sessions: value.sessions, activeSessionId: value.activeSessionId };
}

export function nativeSaveChatHistory(slug: string, history: ChatHistory): void {
  DesignCore.saveChatHistory(slug, JSON.stringify(history));
}

export function nativeAcpNextBatch(turnId: string, afterSeq: number, status: AcpTurnStatus) {
  return DesignCore.acpNextBatch(turnId, afterSeq, status);
}

export type QuestionResponse =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" };

export function nativeAcpRespondQuestion(turnId: string, questionId: string, response: QuestionResponse): void {
  DesignCore.acpRespondQuestion(turnId, questionId, JSON.stringify(response));
}

export function nativeAcpSteer(turnId: string, messageId: number, prompt: string): boolean {
  return DesignCore.acpSteer(turnId, messageId, prompt);
}

export function nativeAcpRespondPermission(
  turnId: string,
  permissionId: string,
  decision: PermissionDecision,
): void {
  DesignCore.acpRespondPermission(turnId, permissionId, decision);
}

export function nativeAcpCancelTurn(turnId: string): void {
  DesignCore.acpCancelTurn(turnId);
}
