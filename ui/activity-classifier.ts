import type { IconName } from "./hugeicons-data";
import type { OrbState } from "./thinking-orbs-engine";

export type AgentCanvasPhase = "thinking" | "research" | "writing" | "reviewing";
export interface AgentCanvasActivity { phase: AgentCanvasPhase; action: string; }
export type ActivityCategory = "write" | "read" | "execute" | "search" | "fetch" | "question" | "think" | "default";
export interface ActivityClassification {
  category: ActivityCategory;
  icon: IconName;
  orbState: OrbState;
  canvasPhase: AgentCanvasPhase;
}

const CATEGORY_META: Record<ActivityCategory, Omit<ActivityClassification, "category">> = {
  write: { icon: "Pencil", orbState: "shaping", canvasPhase: "writing" },
  read: { icon: "Eye", orbState: "weaving", canvasPhase: "thinking" },
  execute: { icon: "Terminal", orbState: "solving", canvasPhase: "writing" },
  search: { icon: "Search", orbState: "searching", canvasPhase: "research" },
  fetch: { icon: "Globe", orbState: "connecting", canvasPhase: "research" },
  question: { icon: "FileText", orbState: "listening", canvasPhase: "thinking" },
  think: { icon: "Brain", orbState: "breathing", canvasPhase: "thinking" },
  default: { icon: "FileText", orbState: "working", canvasPhase: "thinking" },
};

const KIND_TO_CATEGORY: Record<string, ActivityCategory> = {
  edit: "write", write: "write", create: "write", delete: "write", move: "write",
  read: "read", schema: "read", execute: "execute", bash: "execute",
  search: "search", grep: "search", glob: "search", list: "search",
  fetch: "fetch", web: "fetch", question: "question", think: "think",
};

const LABEL_CATEGORY_RULES: ReadonlyArray<[RegExp, ActivityCategory]> = [
  [/\b(?:think|thought|reason|plan)/i, "think"],
  [/\b(?:edit|write|wrote|update|create|patch|delete|move)/i, "write"],
  [/\b(?:read|view|open)/i, "read"],
  [/\b(?:bash|exec|run|command|test|cargo|npm)/i, "execute"],
  [/\b(?:search|grep|glob|find|list)/i, "search"],
  [/\b(?:fetch|web|http|mcp|connect)/i, "fetch"],
  [/\b(?:ask|wait|perm)/i, "question"],
];

const CANVAS_TOOL_RULES: ReadonlyArray<[RegExp, AgentCanvasActivity]> = [
  [/tokens\.(?:json|css)|(?:apply_changes|write_file|edit_file|replace_file|\.html).*token|token.*(?:apply_changes|write_file|edit_file|replace_file|\.html)/i, { phase: "writing", action: "Tokens" }],
  [/apply_changes|write_file|edit_file|replace_file|\.html/i, { phase: "writing", action: "Building" }],
  [/get_design_screenshot|get_design_spec|get_context|get_design_tokens/i, { phase: "reviewing", action: "Inspecting" }],
  [/search_reference|get_reference|list_reference|find_reference/i, { phase: "research", action: "References" }],
  [/design_system/i, { phase: "research", action: "System" }],
  [/generate_asset|crop_reference|compile_asset_prompt|extract_reference_palette/i, { phase: "research", action: "Asset" }],
];

export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

export function classifyActivity(label?: string, kind?: string): ActivityClassification {
  const explicit = (kind ?? "").trim().toLowerCase();
  const byKind = explicit ? KIND_TO_CATEGORY[explicit] : undefined;
  if (byKind) return { category: byKind, ...CATEGORY_META[byKind] };
  const text = (label ?? "").trim();
  const byLabel = text ? LABEL_CATEGORY_RULES.find(([pattern]) => pattern.test(text))?.[1] : undefined;
  const category = byLabel ?? "default";
  return { category, ...CATEGORY_META[category] };
}

export function classifyCanvasActivity(label: string, meta?: string, kind?: string): AgentCanvasActivity {
  if (kind === "think") return { phase: "thinking", action: "Thinking" };
  if (kind === "phase") {
    const trimmed = label.trim();
    return { phase: "thinking", action: trimmed.toLowerCase().includes("connect") ? "Connecting" : trimmed.slice(0, 16) || "Working" };
  }
  const text = `${label} ${meta ?? ""}`;
  return CANVAS_TOOL_RULES.find(([pattern]) => pattern.test(text))?.[1] ?? { phase: "thinking", action: "Thinking" };
}

const NTH_PSEUDO_RE = /:nth-(?:of-type|child)\(\d+\)/g;

const SEGMENT_IDENT_RE = /[#.]([a-zA-Z0-9_-]+)/;

function nearestAncestorName(segments: readonly string[]): string | undefined {
  for (let i = segments.length - 2; i >= 0; i--) {
    const match = SEGMENT_IDENT_RE.exec(segments[i] ?? "")?.[1];
    if (match) return match;
  }
  return undefined;
}

export function formatSelectorLabel(selector: string, tag?: string, text?: string): string {
  const segments = selector.split(/\s*>\s*/).map((s) => s.replace(NTH_PSEUDO_RE, "").trim()).filter(Boolean);
  const leaf = segments[segments.length - 1] ?? "";
  if (tag !== undefined) {
    const lowerTag = tag.toLowerCase();
    const ident = SEGMENT_IDENT_RE.exec(leaf)?.[1];
    if (ident) return `${lowerTag} · ${ident}`;
    const snippet = text?.replace(/\s+/g, " ").trim().slice(0, 22);
    if (snippet && snippet.toLowerCase() !== lowerTag) return `${lowerTag} · ${snippet}`;
    const anc = nearestAncestorName(segments);
    if (anc) return `${lowerTag} in ${anc}`;
    return lowerTag || leaf || selector;
  }
  if (segments.length === 0) return selector;
  const parent = segments.slice(0, -1).filter((seg) => seg !== "html" && seg !== "body" && seg !== "div").at(-1);
  return parent && parent !== leaf ? `${parent} › ${leaf}` : leaf;
}
