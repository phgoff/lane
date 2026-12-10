import type { RaceCandidate, RaceSession } from "../bridge/race";
import { formatCompactEffortLabel, formatCompactModelName } from "./model-label";

export function isRaceBlinded(race: Pick<RaceSession, "blindMode" | "blindRevealed">): boolean {
  return Boolean(race.blindMode && !race.blindRevealed);
}

export function candidateSlotLetter(index: number): string {
  const safe = Math.max(0, Math.floor(index));
  return safe < 26 ? String.fromCharCode(65 + safe) : `${safe + 1}`;
}

export function shortRacePrompt(prompt: string): string {
  return prompt
    .split("\n\n")[0]
    .replace(/^ROUND\s+\d+\s*[—–:-]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatCandidateSummary(raw: string): string {
  return raw
    .replace(/\s*·\s*\d+E\s*\/\s*\d+W\s*$/i, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatElapsedMs(ms?: number | null): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return totalSec < 10 ? `${totalSec.toFixed(1)}s` : `${Math.round(totalSec)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return `${mins}m ${secs < 10 ? "0" : ""}${secs}s`;
}

export function formatCandidateAudit(errors: number, warnings: number): {
  text: string;
  tone: "live" | "muted" | "destructive";
} {
  if (errors > 0) {
    return {
      text: warnings > 0 ? `${errors}E · ${warnings}W` : `${errors}E`,
      tone: "destructive",
    };
  }
  if (warnings > 0) {
    return { text: `${warnings}W`, tone: "muted" };
  }
  return { text: "Clean", tone: "live" };
}

export interface CandidateDisplayName {
  blinded: boolean;
  letter: string;
  primary: string;
  effort: string | null;
  secondary: string | null;
  compact: string;
  accessibilityLabel: string;
}

export function formatCandidateDisplay(
  race: Pick<RaceSession, "blindMode" | "blindRevealed">,
  candidate: Pick<RaceCandidate, "harness" | "label" | "model" | "effort">,
  index: number,
  catalogModels?: ReadonlyArray<{ id: string; label: string }>,
): CandidateDisplayName {
  const letter = candidateSlotLetter(index);
  if (isRaceBlinded(race)) {
    const blindName = `Contender ${letter}`;
    return {
      blinded: true,
      letter,
      primary: blindName,
      effort: null,
      secondary: "Hidden until reveal",
      compact: blindName,
      accessibilityLabel: blindName,
    };
  }
  const harnessName = candidate.label.split(" · ")[0]?.trim() || candidate.label.trim();
  const rawModel = candidate.model?.trim() || null;
  const effort = formatCompactEffortLabel(candidate.effort);

  if (!rawModel) {
    return {
      blinded: false,
      letter,
      primary: harnessName,
      effort,
      secondary: null,
      compact: effort ? `${harnessName} ${effort}` : harnessName,
      accessibilityLabel: candidate.label,
    };
  }

  const cleanModel = formatCompactModelName(rawModel, { harnessLabel: harnessName, catalogModels });
  const compact = effort ? `${cleanModel} ${effort}` : cleanModel;
  return {
    blinded: false,
    letter,
    primary: cleanModel,
    effort,
    secondary: harnessName,
    compact,
    accessibilityLabel: candidate.label,
  };
}
