import { signal } from "nsh";
import { nativeListSkills, nativeReadSkill } from "../bridge/core";
import type { SkillDocument, SkillSummary } from "../types";

export interface ComposerSkillTrigger {
  prefix: "$" | "/" | "/skill:";
  query: string;
  tokenStart: number;
  tokenEnd: number;
}

const skillsByProject = signal<Record<string, SkillSummary[]>>({});
const loadedAtByProject = new Map<string, number>();
const SKILLS_CLIENT_TTL_MS = 10_000;

export function skillsForProject(slug: string): SkillSummary[] {
  return skillsByProject()[slug] ?? [];
}

export function loadSkillsForProject(slug: string, force = false): SkillSummary[] {
  const now = Date.now();
  const lastLoaded = loadedAtByProject.get(slug) ?? 0;
  if (!force && now - lastLoaded < SKILLS_CLIENT_TTL_MS && skillsByProject()[slug]) {
    return skillsByProject()[slug] ?? [];
  }
  const discovered = nativeListSkills(slug);
  loadedAtByProject.set(slug, now);
  skillsByProject.update((prev) => ({ ...prev, [slug]: discovered }));
  return discovered;
}

/**
 * Matches a trailing `$query`, `/query`, or `/skill:query` trigger at start of draft or after whitespace.
 */
function parseSkillTriggerPrefix(raw: string | undefined): ComposerSkillTrigger["prefix"] | null {
  if (raw === "$" || raw === "/" || raw === "/skill:") return raw;
  return null;
}

export function parseComposerSkillTrigger(draft: string): ComposerSkillTrigger | null {
  const match = draft.match(/(?:^|\s)(\$|\/skill:|\/)([A-Za-z0-9._-]*)$/);
  if (!match) return null;
  const full = match[0];
  const prefix = parseSkillTriggerPrefix(match[1]);
  if (!prefix) return null;
  const query = match[2] ?? "";
  const leadingWs = full.length - prefix.length - query.length;
  const tokenStart = (match.index ?? 0) + leadingWs;
  return {
    prefix,
    query,
    tokenStart,
    tokenEnd: draft.length,
  };
}

/**
 * Removes the matched `$query` / `/query` token from the draft while keeping surrounding text clean.
 */
export function stripComposerSkillTrigger(
  draft: string,
  trigger: Pick<ComposerSkillTrigger, "tokenStart" | "tokenEnd">,
): string {
  const before = draft.slice(0, trigger.tokenStart);
  const after = draft.slice(trigger.tokenEnd);
  if (!before.trim() && !after.trim()) return "";
  if (!after.trim()) {
    // Keep a single trailing space if there was text before the trigger so the user can keep typing.
    return before.replace(/\s+$/, " ");
  }
  return `${before.replace(/\s+$/, "")} ${after.replace(/^\s+/, "")}`.trimStart();
}

/**
 * Replaces the matched `$query` / `/query` / `/skill:query` token in-place with `$skillName `
 * so additional skills continue inline from the typed text rather than jumping to the front.
 */
export function replaceComposerSkillTrigger(
  draft: string,
  trigger: Pick<ComposerSkillTrigger, "tokenStart" | "tokenEnd">,
  skillName: string,
): string {
  const before = draft.slice(0, trigger.tokenStart);
  const after = draft.slice(trigger.tokenEnd);
  const token = `$${skillName}`;
  if (!after) return `${before}${token} `;
  return `${before}${token}${/^\s/.test(after) ? "" : " "}${after}`;
}

function fuzzySubsequenceScore(needle: string, haystack: string): number | null {
  let ni = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      if (firstMatch === -1) firstMatch = hi;
      lastMatch = hi;
      ni++;
    }
  }
  if (ni !== needle.length) return null;
  const span = Math.max(0, lastMatch - firstMatch + 1 - needle.length);
  return Math.max(10, 350 - span * 8 - firstMatch * 2);
}

function scoreSkillMatch(skill: SkillSummary, queryLower: string): number {
  const nameLower = skill.name.toLowerCase();
  const descLower = skill.description.toLowerCase();

  if (nameLower === queryLower) return 1000;
  if (nameLower.startsWith(queryLower)) return 850 - Math.min(100, nameLower.length);

  // Word/segment prefix match (e.g. "ui" matches "better-ui" or "frontend_ui")
  const segments = nameLower.split(/[-_./]+/);
  for (let i = 0; i < segments.length; i++) {
    if (segments[i]?.startsWith(queryLower)) {
      return 700 - i * 20 - Math.min(50, nameLower.length);
    }
  }

  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx >= 0) return 550 - nameIdx * 4;

  const fuzzy = fuzzySubsequenceScore(queryLower, nameLower);
  if (fuzzy !== null) return fuzzy;

  const descIdx = descLower.indexOf(queryLower);
  if (descIdx >= 0) return 220 - Math.min(120, Math.floor(descIdx / 2));

  return -1;
}

export function filterSkills(
  skills: readonly SkillSummary[],
  rawQuery: string,
  limit = 25,
): SkillSummary[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return skills.slice(0, limit);
  }
  const scored: Array<{ skill: SkillSummary; score: number }> = [];
  for (const skill of skills) {
    const score = scoreSkillMatch(skill, query);
    if (score >= 0) {
      // Subtle preference for project-local skills on equal match quality.
      const scopeBonus = skill.scope === "project" ? 5 : 0;
      scored.push({ skill, score: score + scopeBonus });
    }
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.skill.name.toLowerCase().localeCompare(b.skill.name.toLowerCase()),
  );
  return scored.slice(0, limit).map((entry) => entry.skill);
}

/**
 * Extracts explicit skill mentions (`$skill-name` or `/skill:skill-name`) from prompt text.
 * Requires the skill name to begin with a letter so currency amounts like `$20` are ignored.
 */
export function extractSkillMentionsFromText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const pattern = /(?:^|\s)(?:\$|\/skill:)([A-Za-z][A-Za-z0-9._-]*)(?=\s|$|[.,!?;:)\]])/g;
  for (const match of text.matchAll(pattern)) {
    const name = match[1]?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(name);
  }
  return found;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatAttachedSkillsBlock(docs: readonly SkillDocument[]): string {
  if (docs.length === 0) return "";
  const entries = docs.map((doc) => {
    const attrs = `name="${escapeXmlAttr(doc.name)}" scope="${escapeXmlAttr(doc.scope)}" path="${escapeXmlAttr(doc.path)}"`;
    return `<skill ${attrs}>\n${doc.body.trim()}\n</skill>`;
  });
  return [
    "<attached_skills>",
    "Follow the instructions in the attached skill(s) below when completing this request.",
    ...entries,
    "</attached_skills>",
  ].join("\n\n");
}

export function resolveAttachedSkillsBlock(
  slug: string,
  skillNames: readonly string[],
): { block: string; docs: SkillDocument[] } {
  const docs: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const rawName of skillNames) {
    const key = rawName.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const doc = nativeReadSkill(rawName, slug);
    if (doc) {
      docs.push(doc);
    }
  }
  return {
    block: formatAttachedSkillsBlock(docs),
    docs,
  };
}

export function enrichPromptWithInlineSkills(
  slug: string,
  prompt: string,
): { prompt: string; resolvedNames: string[] } {
  if (prompt.includes("<attached_skills>")) {
    return { prompt, resolvedNames: [] };
  }
  const inlineNames = extractSkillMentionsFromText(prompt);
  if (inlineNames.length === 0) {
    return { prompt, resolvedNames: [] };
  }
  const { block, docs } = resolveAttachedSkillsBlock(slug, inlineNames);
  if (!block) {
    return { prompt, resolvedNames: [] };
  }
  return {
    prompt: `${prompt}\n\n${block}`,
    resolvedNames: docs.map((d) => d.name),
  };
}

export function prepareChatSubmissionWithSkills(
  slug: string,
  withSelection: string,
  attachedSkills: readonly SkillSummary[],
): { prompt: string; displayText: string; resolvedSkillNames: string[] } {
  const trimmed = withSelection.trim();
  const inlineNames = extractSkillMentionsFromText(trimmed);
  const inlineLower = new Set(inlineNames.map((n) => n.toLowerCase()));

  const chipTokensToPrepend: string[] = [];
  const allNames: string[] = [];
  const seenNames = new Set<string>();

  for (const skill of attachedSkills) {
    const key = skill.name.toLowerCase();
    if (!seenNames.has(key)) {
      seenNames.add(key);
      allNames.push(skill.name);
    }
    if (!inlineLower.has(key)) {
      chipTokensToPrepend.push(`$${skill.name}`);
    }
  }
  for (const name of inlineNames) {
    const key = name.toLowerCase();
    if (!seenNames.has(key)) {
      seenNames.add(key);
      allNames.push(name);
    }
  }

  const displayText =
    chipTokensToPrepend.length > 0
      ? `${chipTokensToPrepend.join(" ")} ${trimmed}`.trim()
      : trimmed;

  if (allNames.length === 0) {
    return {
      prompt: displayText,
      displayText,
      resolvedSkillNames: [],
    };
  }

  const { block, docs } = resolveAttachedSkillsBlock(slug, allNames);
  return {
    prompt: block ? `${displayText}\n\n${block}` : displayText,
    displayText,
    resolvedSkillNames: docs.map((d) => d.name),
  };
}
