const KNOWN_PROVIDER_PREFIX_RE =
  /^(?:anthropic|openai|google|xai|openrouter|antigravity|claude|codex|codex-business|opencode|grok|pi)\s*\/\s*/i;
const GENERIC_NAMESPACE_PREFIX_RE = /^[a-z][a-z0-9._-]*\//i;
const KNOWN_VENDOR_WORD_RE = /^(?:Anthropic|OpenAI|Google|xAI)\s+/i;
const KNOWN_HARNESS_DEFAULT_RE =
  /^(?:Antigravity|Claude Code|Codex|Grok Build|OpenCode|Pi)\s+Default$/i;

const UPPER_TOKENS: Record<string, string> = {
  gpt: "GPT",
  glm: "GLM",
  kimi: "Kimi",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  grok: "Grok",
};

const LOWER_TOKENS = new Set(["o1", "o3", "o4", "4o"]);

const EFFORT_LABELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Max",
  max: "Max",
  ultra: "Ultra",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function humanizeSlugModel(slug: string): string {
  let clean = slug.trim();
  clean = clean.replace(/-\d{8}$/, "");
  clean = clean.replace(/-(?:preview|latest)$/i, "");
  const parts = clean.split("-").filter(Boolean);
  if (parts.length === 0) return slug.trim();

  const words: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const lower = part.toLowerCase();
    // Join Claude-style major-minor digits: "4", "6" -> "4.6"
    if (/^\d+$/.test(part) && i + 1 < parts.length && /^\d{1,2}$/.test(parts[i + 1])) {
      words.push(`${part}.${parts[i + 1]}`);
      i += 1;
      continue;
    }
    if (UPPER_TOKENS[lower]) {
      words.push(UPPER_TOKENS[lower]);
    } else if (LOWER_TOKENS.has(lower)) {
      words.push(lower);
    } else if (/^\d+b$/i.test(part)) {
      words.push(part.toUpperCase());
    } else {
      words.push(part[0].toUpperCase() + part.slice(1));
    }
  }
  return words.join(" ").replace(/\bGPT (\d[\w.]*)/g, "GPT-$1");
}

function resolveCatalogModelLabel(
  text: string,
  catalogModels?: ReadonlyArray<{ id: string; label: string }>,
): string {
  if (!catalogModels || catalogModels.length === 0) return text;
  const stripped = text.includes("/") ? text.slice(text.indexOf("/") + 1) : text;
  const match = catalogModels.find((m) => m.id === text || m.id === stripped);
  return match?.label?.trim() || text;
}

function isHarnessDefaultLabel(text: string, harnessLabel?: string | null): boolean {
  const cleanHarness = harnessLabel?.trim();
  if (cleanHarness && new RegExp(`^${escapeRegExp(cleanHarness)}\\s+Default$`, "i").test(text)) {
    return true;
  }
  return KNOWN_HARNESS_DEFAULT_RE.test(text);
}

function stripVendorAndFamilyPrefixes(text: string): string {
  return text
    .replace(KNOWN_VENDOR_WORD_RE, "")
    .trim()
    .replace(/^Claude\s+(?=(?:Fable|Opus|Sonnet|Haiku|\d))/i, "")
    .trim()
    .replace(/^Gemini\s+(?=\d)/i, "")
    .trim()
    .replace(/\s+Preview$/i, "")
    .trim();
}

/**
 * Formats a verbose agent/provider model label or raw ID into a concise model-only name
 * (e.g. "Claude Opus 5.5" -> "Opus 5.5", "Gemini 4 Neon" -> "4 Neon",
 * "Grok Build Default" -> "Default", "Default (recommended)" -> "Default").
 */
export function formatCompactModelName(
  raw: string | null | undefined,
  opts?: {
    harnessLabel?: string | null;
    catalogModels?: ReadonlyArray<{ id: string; label: string }>;
  },
): string {
  const input = (raw ?? "").trim();
  if (!input) return "Default";

  let text = resolveCatalogModelLabel(input, opts?.catalogModels);
  text = text.replace(/\s*\((?:recommended|default)\)\s*$/i, "").trim();

  if (KNOWN_PROVIDER_PREFIX_RE.test(text)) {
    text = text.replace(KNOWN_PROVIDER_PREFIX_RE, "").trim();
  } else if (!text.includes(" ") && GENERIC_NAMESPACE_PREFIX_RE.test(text)) {
    text = text.replace(GENERIC_NAMESPACE_PREFIX_RE, "").trim();
  }

  if (!text.includes(" ") && !text.includes("/") && text.includes("-")) {
    text = humanizeSlugModel(text);
  }

  if (isHarnessDefaultLabel(text, opts?.harnessLabel)) return "Default";

  return stripVendorAndFamilyPrefixes(text) || input;
}

/**
 * Formats a reasoning effort ID into a clean display label, or returns null when default/unset.
 */
export function formatCompactEffortLabel(
  effort: string | null | undefined,
  harnessEfforts?: ReadonlyArray<{ id: string; label: string }>,
): string | null {
  const raw = (effort ?? "").trim();
  if (!raw || raw.toLowerCase() === "default") return null;
  const fromCatalog = harnessEfforts
    ?.find((choice) => choice.id === raw)
    ?.label?.trim()
    .replace(/^Thinking:\s*/i, "")
    .trim();
  if (fromCatalog && fromCatalog.toLowerCase() !== "default") {
    return fromCatalog[0].toUpperCase() + fromCatalog.slice(1);
  }
  const canonical = EFFORT_LABELS[raw.toLowerCase()];
  if (canonical) return canonical;
  const clean = raw.replace(/^Thinking:\s*/i, "").trim();
  if (!clean || clean.toLowerCase() === "default") return null;
  return clean[0].toUpperCase() + clean.slice(1);
}
