import { expect, test } from "nsh/test";
import { formatCompactEffortLabel, formatCompactModelName } from "../components/model-label";
import { formatCandidateDisplay, formatCandidateSummary } from "../components/race-format";
import type { RaceCandidate, RaceSession } from "../bridge/race";

const makeRace = (overrides: Partial<RaceSession> = {}): RaceSession => ({
  raceId: "race-1",
  slug: "starter-ios-app",
  prompt: "Redesign onboarding",
  status: "completed",
  createdMs: 0,
  blindMode: false,
  blindRevealed: false,
  candidates: [],
  ...overrides,
});

const makeCandidate = (overrides: Partial<RaceCandidate> = {}): RaceCandidate => ({
  candidateId: "cand-1",
  harness: "antigravity-pro",
  label: "Pro · gemini-4-neon · medium",
  model: "gemini-4-neon",
  effort: "medium",
  workspaceDir: "/tmp/lane-test/projects/starter-ios-app/_races/race-1/cand-1",
  status: "completed",
  revision: 1,
  auditErrors: 0,
  auditWarnings: 0,
  auditDiagnostics: [],
  summary: "Clean",
  toolCalls: 0,
  ...overrides,
});

test("formatCompactModelName strips vendor/provider prefixes and default noise", () => {
  expect(formatCompactModelName("Claude Opus 5.5")).toBe("Opus 5.5");
  expect(formatCompactModelName("Claude Fable 5.2")).toBe("Fable 5.2");
  expect(formatCompactModelName("Claude Sonnet 5.5")).toBe("Sonnet 5.5");
  expect(formatCompactModelName("Gemini 4 Neon")).toBe("4 Neon");
  expect(formatCompactModelName("Gemini 4 Carbon")).toBe("4 Carbon");
  expect(formatCompactModelName("Gemini 3.1 Pro Preview")).toBe("3.1 Pro");
  expect(formatCompactModelName("Grok Build Default", { harnessLabel: "Grok Build" })).toBe("Default");
  expect(formatCompactModelName("Default (recommended)", { harnessLabel: "Claude Code" })).toBe("Default");
  expect(formatCompactModelName("Pro Default", { harnessLabel: "Pro" })).toBe("Default");
  expect(formatCompactModelName("OpenCode / Big Pickle", { harnessLabel: "OpenCode" })).toBe("Big Pickle");
  expect(formatCompactModelName("anthropic/claude-opus-4-6")).toBe("Opus 4.6");
  expect(formatCompactModelName("google/gemini-3.1-pro-preview")).toBe("3.1 Pro");
  expect(formatCompactModelName("openai/gpt-5.3-codex")).toBe("GPT-5.3 Codex");
  expect(formatCompactModelName("codex-business/gpt-6.2-sol")).toBe("GPT-6.2 Sol");
  expect(formatCompactModelName("tokenlab/DeepSeek-V4.1-Flash")).toBe("DeepSeek V4.1 Flash");
  expect(formatCompactModelName("GPT-5.4-Mini")).toBe("GPT-5.4 Mini");
  expect(formatCompactModelName("Orchestrator (Neon)")).toBe("Orchestrator (Neon)");
  expect(formatCompactModelName("Sonnet (1M context)")).toBe("Sonnet (1M context)");
  expect(
    formatCompactModelName("fixture/selected", {
      catalogModels: [{ id: "fixture/selected", label: "Fixture Selected" }],
    }),
  ).toBe("Fixture Selected");
});

test("formatCompactEffortLabel normalizes efforts and hides default", () => {
  expect(formatCompactEffortLabel(null)).toBe(null);
  expect(formatCompactEffortLabel("")).toBe(null);
  expect(formatCompactEffortLabel("default")).toBe(null);
  expect(formatCompactEffortLabel("medium")).toBe("Medium");
  expect(formatCompactEffortLabel("high")).toBe("High");
  expect(formatCompactEffortLabel("xhigh")).toBe("Max");
  expect(formatCompactEffortLabel("ultra")).toBe("Ultra");
  expect(
    formatCompactEffortLabel("xhigh", [{ id: "xhigh", label: "Extra" }]),
  ).toBe("Extra");
  expect(
    formatCompactEffortLabel("off", [{ id: "off", label: "Thinking: off" }]),
  ).toBe("Off");
});

test("formatCandidateDisplay returns compact model, separate effort, and clean harness subtitle", () => {
  const race = makeRace();
  const display = formatCandidateDisplay(
    race,
    makeCandidate(),
    0,
    [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
  );
  expect(display.primary).toBe("4 Neon");
  expect(display.effort).toBe("Medium");
  expect(display.secondary).toBe("Pro");
  expect(display.accessibilityLabel).toBe("Pro · gemini-4-neon · medium");
  expect(display.blinded).toBe(false);

  const defaultEffort = formatCandidateDisplay(
    race,
    makeCandidate({ harness: "claude", label: "Claude Code · claude-opus-5-5", model: "claude-opus-5-5", effort: "default" }),
    1,
    [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
  );
  expect(defaultEffort.primary).toBe("Opus 5.5");
  expect(defaultEffort.effort).toBe(null);
  expect(defaultEffort.secondary).toBe("Claude Code");

  const blinded = formatCandidateDisplay(makeRace({ blindMode: true, blindRevealed: false }), makeCandidate(), 2);
  expect(blinded.primary).toBe("Contender C");
  expect(blinded.effort).toBe(null);
  expect(blinded.secondary).toBe("Hidden until reveal");
  expect(blinded.blinded).toBe(true);
});

test("formatCandidateSummary strips markdown links, inline code, and trailing audit counts", () => {
  expect(
    formatCandidateSummary(
      "Built [landing-home.html](file:///tmp/demo/_races/race-3/cand-1/pages/landing-home.html) using `tokens.css` · 1E / 2W",
    ),
  ).toBe("Built landing-home.html using tokens.css");
  expect(formatCandidateSummary("Custom ACP turn completed. Updated `pages/home.html`.")).toBe(
    "Custom ACP turn completed. Updated pages/home.html.",
  );
});
