import type {
  CanvasReference,
  DesignCanvasPage,
  DesignDevice,
  DesignFrame,
  DesignProject,
  FrameStatus,
  PersistedComment,
  WriteLockState,
} from "lane/core";

export type {
  CanvasReference,
  DesignCanvasPage,
  DesignDevice,
  DesignFrame,
  DesignProject,
  FrameStatus,
  PersistedComment,
  WriteLockState,
};

export interface DesignProjectSummary {
  slug: string;
  project: DesignProject;
  source: "rust" | "sample";
  projectDir?: string;
}

export type LayerKind =
  | "container"
  | "text"
  | "image"
  | "button"
  | "input"
  | "svg"
  | "heading";

export interface LayerNode {
  selector: string;
  parentSelector?: string | null;
  tag: string;
  kind?: LayerKind;
  label: string;
  depth: number;
  childCount: number;
  hasChildren?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface PickedElement {
  tagName: string;
  selector: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
}

export type DesignComment = PersistedComment;

export interface TraceStep {
  id: string;
  label: string;
  kind?: string;
  meta?: string;
  detail?: string;
  status: "running" | "done" | "error";
}

export interface TurnCost {
  amount: number;
  currency: string;
}

export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  cost?: TurnCost;
}

export interface McpSearchCard {
  id: string;
  title: string;
  app?: string;
  pattern?: string;
  thumbnailUrl?: string;
  summary?: string;
  platform?: string;
  theme?: string;
  referenceId?: string;
  filePath?: string;
}

export type ReasoningEffort = "default" | "low" | "medium" | "high" | "max";

export interface AgentActivityStep {
  id: string;
  label: string;
  kind?: string;
  meta?: string;
  detail?: string;
  status: "running" | "done" | "error";
  ts?: number;
}

export interface TurnChange {
  path: string;
  action: "added" | "edited" | "deleted";
}

export interface ChatAgent {
  harness: string;
  modelId: string;
  label: string;
}

export interface ChatHandoff {
  from: ChatAgent;
  to: ChatAgent;
}

export interface ChatCompaction {
  id: string;
  mode: "auto" | "manual" | "native";
  beforeTokens?: number;
  afterTokens?: number;
  summary?: string;
  focus?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  steps?: TraceStep[];
  stepDurationMs?: number;
  mcpCards?: McpSearchCard[];
  reasoningEffort?: ReasoningEffort;
  guidance?: "steered" | "unconfirmed";
  agent?: ChatAgent;
  handoff?: ChatHandoff;
  compaction?: ChatCompaction;
  activity?: AgentActivityStep[];
  changes?: TurnChange[];
  turnStatus?: "running" | "done" | "cancelled" | "failed";
  startedAtMs?: number;
  turnCheckpointId?: string;
  reverted?: boolean;
  usage?: TurnUsage;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  messages: ChatMessage[];
  agent?: ChatAgent;
  reasoningEffort?: string;
  compactionSummary?: string;
  compactedUpToMessageId?: string;
  pendingSessionRestart?: boolean;
  autoCompactPending?: boolean;
}

export interface SemanticColorRole {
  group: "Surfaces" | "Text and borders" | "Controls and actions";
  token: string;
  label: string;
  lightHex: string;
  darkHex: string;
}

export type InspectorTab = "inspect" | "theme" | "comments";
export type CanvasTool = "select" | "hand" | "comment" | "play";

export type SkillScope = "project" | "personal";

export interface SkillSummary {
  name: string;
  description: string;
  scope: SkillScope;
  source: string;
  path: string;
}

export interface SkillDocument extends SkillSummary {
  body: string;
  truncated: boolean;
}
