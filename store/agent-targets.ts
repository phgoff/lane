import { signal, untracked, type Signal } from "nsh";
import type { LayerNode } from "../types";
import { assertNever, formatSelectorLabel } from "../ui/activity-classifier";

export interface AgentElementRect { x: number; y: number; width: number; height: number; }

interface AgentElementTargetBase {
  id: string; selector: string; tag: string; label: string; rect: AgentElementRect;
  agentId?: string; agentLabel?: string; agentColor?: string; agentHarness?: string; updatedAt: number;
}

export type AgentElementTarget =
  | (AgentElementTargetBase & { state: "building"; expiresAt?: number })
  | (AgentElementTargetBase & { state: "updated"; expiresAt: number });

export type SelectorClue =
  | { kind: "selector"; value: string } | { kind: "id"; value: string }
  | { kind: "class"; value: string } | { kind: "token"; value: string };

export interface TargetAttribution { agentId?: string; agentLabel?: string; agentColor?: string; agentHarness?: string; }
interface ScoredCandidate { node: LayerNode; rect: AgentElementRect; score: number; }
interface FrameTargetEntry {
  targets: Signal<AgentElementTarget[]>;
  beforeLayers?: ReadonlyArray<LayerNode>;
  workUntil: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

const UPDATED_REVEAL_MS = 2600;
const BUILDING_TARGET_TTL_MS = 20_000;
const POST_TURN_DIFF_WINDOW_MS = 5000;
const HEX_COLOR_RE = /^[0-9a-f]{3,8}$/i;
const CLASS_NAME_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]*$/;
const IGNORED_DOT_EXT = new Set("html htm css js jsx ts tsx json md png jpg jpeg webp svg gif pdf txt toml yaml yml rs py sh".split(" "));
const SEMANTIC_TOKENS = new Set("header nav navbar hero footer pricing bento cta testimonial testimonials sidebar modal toolbar faq showcase gallery stats chart features feature card button badge marquee dock".split(" "));

const EMPTY_TARGETS: AgentElementTarget[] = [];
const entriesByFrame = new Map<string, FrameTargetEntry>();
const targetEpochByProject = new Map<string, Signal<number>>();
const frameKey = (slug: string, frameId: string) => `${slug}\0${frameId}`;

function getProjectTargetEpoch(slug: string): Signal<number> {
  let sig = targetEpochByProject.get(slug);
  if (!sig) {
    sig = signal(0);
    targetEpochByProject.set(slug, sig);
  }
  return sig;
}

function getFrameEntry(slug: string, frameId: string): FrameTargetEntry {
  const key = frameKey(slug, frameId);
  let entry = entriesByFrame.get(key);
  if (!entry) {
    entry = { targets: signal<AgentElementTarget[]>([]), workUntil: 0 };
    entriesByFrame.set(key, entry);
    getProjectTargetEpoch(slug).update((n) => n + 1);
  }
  return entry;
}

function clearEntryTimer(entry: FrameTargetEntry): void {
  if (entry.expiryTimer !== undefined) {
    clearTimeout(entry.expiryTimer);
    entry.expiryTimer = undefined;
  }
}

function targetExpiresAt(target: AgentElementTarget): number {
  return target.state === "updated" ? target.expiresAt : (target.expiresAt ?? target.updatedAt + BUILDING_TARGET_TTL_MS);
}

function scheduleTargetExpiry(entry: FrameTargetEntry, targets: ReadonlyArray<AgentElementTarget>): void {
  clearEntryTimer(entry);
  let earliest = Infinity;
  for (const t of targets) {
    const exp = targetExpiresAt(t);
    if (exp < earliest) earliest = exp;
  }
  if (!Number.isFinite(earliest)) return;
  entry.expiryTimer = setTimeout(() => {
    entry.expiryTimer = undefined;
    const current = untracked(entry.targets);
    const now = Date.now();
    const remaining = current.filter((item) => targetExpiresAt(item) > now);
    if (remaining.length !== current.length) entry.targets.set(remaining);
    if (remaining.length > 0) scheduleTargetExpiry(entry, remaining);
  }, Math.max(40, earliest - Date.now() + 20));
}

function clampElementRect(rect: AgentElementRect | undefined, frameW: number, frameH: number): AgentElementRect | null {
  if (!rect || rect.width < 16 || rect.height < 12) return null;
  if (rect.width > frameW * 0.96 && rect.height > frameH * 0.72) return null;
  if (rect.x + rect.width < 4 || rect.y + rect.height < 4 || rect.x > frameW - 4 || rect.y > frameH - 4) return null;
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  const width = Math.min(Math.round(rect.width), Math.max(0, Math.round(frameW - x)));
  const height = Math.min(Math.round(rect.height), Math.max(0, Math.round(frameH - y)));
  return width >= 16 && height >= 12 ? { x, y, width, height } : null;
}

function rectOverlapRatio(a: AgentElementRect, b: AgentElementRect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.max(1, Math.min(a.width * a.height, b.width * b.height)) : 0;
}

function selectNonOverlappingTargets(
  candidates: ReadonlyArray<ScoredCandidate>,
  opts: { maxTargets: number; overlapLimit: number; state: "building" | "updated"; attribution?: TargetAttribution },
): AgentElementTarget[] {
  const now = Date.now();
  const picked: AgentElementTarget[] = [];
  for (const { node, rect } of candidates) {
    if (picked.some((existing) => rectOverlapRatio(existing.rect, rect) > opts.overlapLimit)) continue;
    const base: AgentElementTargetBase = {
      id: `${opts.state === "building" ? "build" : "live"}:${node.selector}`,
      selector: node.selector,
      tag: node.tag.toLowerCase(),
      label: formatSelectorLabel(node.selector, node.tag),
      rect,
      ...(opts.attribution?.agentId ? { agentId: opts.attribution.agentId } : {}),
      ...(opts.attribution?.agentLabel ? { agentLabel: opts.attribution.agentLabel } : {}),
      ...(opts.attribution?.agentColor ? { agentColor: opts.attribution.agentColor } : {}),
      ...(opts.attribution?.agentHarness ? { agentHarness: opts.attribution.agentHarness } : {}),
      updatedAt: now,
    };
    picked.push(
      opts.state === "updated"
        ? { ...base, state: "updated", expiresAt: now + UPDATED_REVEAL_MS }
        : { ...base, state: "building", expiresAt: now + BUILDING_TARGET_TTL_MS },
    );
    if (picked.length >= opts.maxTargets) break;
  }
  return picked.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
}

const CLUE_PATTERNS: ReadonlyArray<{ regex: RegExp; kind: SelectorClue["kind"]; accept?: (v: string) => boolean }> = [
  { regex: /@element:([^\s)\]`"']+)/g, kind: "selector" },
  { regex: /\bid\s*=\s*["']([a-zA-Z][a-zA-Z0-9_-]{1,48})["']/g, kind: "id" },
  { regex: /(?:^|[\s(>,"'`])#([a-zA-Z][a-zA-Z0-9_-]{1,48})\b/g, kind: "id", accept: (v) => !HEX_COLOR_RE.test(v) },
  { regex: /(?:^|[\s(>,"'`a-zA-Z0-9_-])\.([a-zA-Z][a-zA-Z0-9_-]{2,48})\b/g, kind: "class", accept: (v) => !IGNORED_DOT_EXT.has(v.toLowerCase()) },
];

export function extractSelectorClues(text: string): SelectorClue[] {
  if (!text.trim()) return [];
  const found = new Map<string, SelectorClue>();
  const add = (kind: SelectorClue["kind"], value: string) => { found.set(`${kind}\0${value}`, { kind, value }); };
  for (const { regex, kind, accept } of CLUE_PATTERNS) {
    for (const m of text.matchAll(regex)) {
      const value = m[1]?.trim();
      if (value && (!accept || accept(value))) add(kind, value);
    }
  }
  for (const m of text.matchAll(/\bclass\s*=\s*["']([^"']{2,120})["']/g)) {
    for (const cls of (m[1] ?? "").split(/\s+/)) if (cls.length >= 3 && CLASS_NAME_RE.test(cls)) add("class", cls);
  }
  for (const m of text.toLowerCase().matchAll(/\b([a-z]{3,20})\b/g)) {
    if (m[1] && SEMANTIC_TOKENS.has(m[1])) add("token", m[1]);
  }
  return Array.from(found.values());
}

function scoreClue(clue: SelectorClue, selectorLower: string, labelLower: string, tagLower: string): number {
  switch (clue.kind) {
    case "selector": {
      const wanted = clue.value.toLowerCase();
      if (selectorLower === wanted) return 120;
      return selectorLower.endsWith(wanted) ? 70 : 0;
    }
    case "id": return selectorLower.includes(`#${clue.value.toLowerCase()}`) ? 45 : 0;
    case "class": return selectorLower.includes(`.${clue.value.toLowerCase()}`) ? 30 : 0;
    case "token":
      if (tagLower === clue.value) return 16;
      if (selectorLower.includes(clue.value)) return 14;
      return labelLower.includes(clue.value) ? 8 : 0;
    default: return assertNever(clue);
  }
}

export function matchLayersForClues(
  layers: ReadonlyArray<LayerNode>, clues: ReadonlyArray<SelectorClue>,
  frameW: number, frameH: number, maxTargets = 3, attribution?: TargetAttribution,
): AgentElementTarget[] {
  if (layers.length === 0 || clues.length === 0) return [];
  const frameArea = Math.max(1, frameW * frameH);
  const scored: ScoredCandidate[] = [];
  for (const node of layers) {
    const rect = clampElementRect(node.rect, frameW, frameH);
    if (!rect) continue;
    let score = 0;
    const [sel, lbl, tag] = [node.selector.toLowerCase(), node.label.toLowerCase(), node.tag.toLowerCase()];
    for (const clue of clues) score += scoreClue(clue, sel, lbl, tag);
    if (score <= 0) continue;
    const areaRatio = (rect.width * rect.height) / frameArea;
    if (areaRatio >= 0.008 && areaRatio <= 0.4) score += 4;
    scored.push({ node, rect, score });
  }
  scored.sort((a, b) => b.score - a.score || a.rect.y - b.rect.y);
  return selectNonOverlappingTargets(scored, { maxTargets, overlapLimit: 0.65, state: "building", attribution });
}

function scoreChangedLayer(node: LayerNode, prev: LayerNode | undefined, rect: AgentElementRect, frameArea: number): number {
  let score = prev ? 0 : 35;
  if (prev) {
    if (prev.label !== node.label) score += 28;
    if (prev.rect) {
      if (Math.abs(prev.rect.width - rect.width) >= 2 || Math.abs(prev.rect.height - rect.height) >= 2) score += 24;
      else if (Math.abs(prev.rect.x - rect.x) >= 2 || Math.abs(prev.rect.y - rect.y) >= 2) score += 16;
    }
  }
  if (score <= 0) return 0;
  if (node.childCount === 0) score += 6;
  else if (node.childCount <= 4) score += 4;
  const areaRatio = (rect.width * rect.height) / frameArea;
  return areaRatio >= 0.01 && areaRatio <= 0.42 ? score + 5 : score;
}

function collapseChangedSiblings(
  changed: ScoredCandidate[], afterBySelector: ReadonlyMap<string, LayerNode>, frameW: number, frameH: number,
): { candidates: ScoredCandidate[]; promoted: Set<string> } {
  const counts = new Map<string, number>();
  const changedSels = new Set(changed.map((c) => c.node.selector));
  for (const item of changed) {
    if (item.node.parentSelector) counts.set(item.node.parentSelector, (counts.get(item.node.parentSelector) ?? 0) + 1);
  }
  const promoted = new Set<string>();
  const merged = [...changed];
  for (const [parentSel, count] of counts) {
    if (count < 3) continue;
    const parentNode = afterBySelector.get(parentSel);
    const parentRect = parentNode ? clampElementRect(parentNode.rect, frameW, frameH) : null;
    if (!parentNode || !parentRect) continue;
    promoted.add(parentSel);
    if (!changedSels.has(parentSel)) merged.push({ node: parentNode, rect: parentRect, score: 48 });
  }
  return { candidates: merged.filter((item) => !item.node.parentSelector || !promoted.has(item.node.parentSelector)), promoted };
}

export function diffChangedLayerTargets(
  before: ReadonlyArray<LayerNode>, after: ReadonlyArray<LayerNode>,
  frameW: number, frameH: number, maxTargets = 4, attribution?: TargetAttribution,
): AgentElementTarget[] {
  if (after.length === 0) return [];
  const beforeBySel = new Map(before.map((n) => [n.selector, n]));
  const afterBySel = new Map(after.map((n) => [n.selector, n]));
  const frameArea = Math.max(1, frameW * frameH);
  const changed: ScoredCandidate[] = [];
  for (const node of after) {
    const rect = clampElementRect(node.rect, frameW, frameH);
    const score = rect ? scoreChangedLayer(node, beforeBySel.get(node.selector), rect, frameArea) : 0;
    if (rect && score > 0) changed.push({ node, rect, score });
  }
  if (changed.length === 0) return [];
  const { candidates, promoted } = collapseChangedSiblings(changed, afterBySel, frameW, frameH);
  candidates.sort((a, b) => (Number(promoted.has(b.node.selector)) - Number(promoted.has(a.node.selector))) || b.score - a.score || a.node.depth - b.node.depth);
  return selectNonOverlappingTargets(candidates, { maxTargets, overlapLimit: 0.6, state: "updated", attribution });
}

export const liveAgentTargetsForFrame = (slug: string, frameId: string): AgentElementTarget[] => {
  const entry = entriesByFrame.get(frameKey(slug, frameId));
  if (!entry) {
    // Subscribe once per project instead of allocating 4,000 idle per-frame signals on open.
    void getProjectTargetEpoch(slug)();
    return EMPTY_TARGETS;
  }
  return entry.targets();
};

export function visibleCursorTargetsForFrame(
  slug: string,
  frameId: string,
  isWorking: boolean,
): AgentElementTarget[] {
  const targets = liveAgentTargetsForFrame(slug, frameId);
  if (targets.length === 0) return targets;
  const now = Date.now();
  return targets.filter((item) => (isWorking || item.state === "updated") && targetExpiresAt(item) > now);
}

export function snapshotAgentBeforeLayers(slug: string, frameId: string, layers: ReadonlyArray<LayerNode>): void {
  const entry = getFrameEntry(slug, frameId);
  entry.beforeLayers = layers;
  entry.workUntil = Date.now() + 60_000;
}

export function setAgentBuildingTargets(slug: string, frameId: string, targets: AgentElementTarget[]): void {
  const entry = getFrameEntry(slug, frameId);
  entry.workUntil = Date.now() + 60_000;
  entry.targets.set(targets);
  scheduleTargetExpiry(entry, targets);
}

export function reconcileAgentLayerDiff(
  slug: string, frameId: string, nextLayers: ReadonlyArray<LayerNode>,
  frameW: number, frameH: number, isWorkingNow: boolean, attribution?: TargetAttribution,
): AgentElementTarget[] {
  const existing = entriesByFrame.get(frameKey(slug, frameId));
  if (!isWorkingNow && (!existing || Date.now() > existing.workUntil)) return [];
  const entry = existing ?? getFrameEntry(slug, frameId);
  const before = entry.beforeLayers;
  entry.beforeLayers = nextLayers;
  if (!before) return [];
  const changed = diffChangedLayerTargets(before, nextLayers, frameW, frameH, 4, attribution);
  if (changed.length === 0) return [];
  entry.targets.set(changed);
  scheduleTargetExpiry(entry, changed);
  return changed;
}

export function finishAgentFrameWork(slug: string, frameId: string): void {
  const entry = entriesByFrame.get(frameKey(slug, frameId));
  if (!entry) return;
  finishEntry(entry);
}

function finishEntry(entry: FrameTargetEntry): void {
  const now = Date.now();
  entry.workUntil = now + POST_TURN_DIFF_WINDOW_MS;
  const current = untracked(entry.targets);
  const remaining = current.filter((item) => item.state === "updated" && item.expiresAt > now);
  if (remaining.length !== current.length) entry.targets.set(remaining);
  scheduleTargetExpiry(entry, remaining);
}

export function finishAllAgentWorkForProject(slug: string): void {
  const prefix = `${slug}\0`;
  for (const [key, entry] of entriesByFrame) {
    if (key.startsWith(prefix)) finishEntry(entry);
  }
}

export function clearAgentTargetsForFrame(slug: string, frameId: string): void {
  const entry = entriesByFrame.get(frameKey(slug, frameId));
  if (!entry) return;
  clearEntryTimer(entry);
  entry.beforeLayers = undefined;
  entry.workUntil = 0;
  if (untracked(entry.targets).length > 0) entry.targets.set([]);
}

export function clearAllAgentTargetsForProject(slug: string): void {
  const prefix = `${slug}\0`;
  for (const [key, entry] of entriesByFrame) {
    if (!key.startsWith(prefix)) continue;
    clearEntryTimer(entry);
    entry.beforeLayers = undefined;
    entry.workUntil = 0;
    if (untracked(entry.targets).length > 0) entry.targets.set([]);
  }
}
