import type { RaceCandidate, RaceSession } from "../bridge/race";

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
  secondary: string | null;
  compact: string;
  accessibilityLabel: string;
}

export function formatCandidateDisplay(
  race: Pick<RaceSession, "blindMode" | "blindRevealed">,
  candidate: Pick<RaceCandidate, "harness" | "label" | "model" | "effort">,
  index: number,
): CandidateDisplayName {
  const letter = candidateSlotLetter(index);
  if (isRaceBlinded(race)) {
    const blindName = `Contender ${letter}`;
    return {
      blinded: true,
      letter,
      primary: blindName,
      secondary: "Hidden until reveal",
      compact: blindName,
      accessibilityLabel: blindName,
    };
  }
  const harnessName = candidate.label.split(" · ")[0]?.trim() || candidate.label.trim();
  const rawModel = candidate.model?.trim() || null;
  const prefix = `${candidate.harness}/`;
  let cleanModel: string | null = null;
  if (rawModel) {
    cleanModel = rawModel.startsWith(prefix) ? rawModel.slice(prefix.length) : rawModel;
  }
  const effort = candidate.effort?.trim() || null;

  if (!cleanModel) {
    return {
      blinded: false,
      letter,
      primary: harnessName,
      secondary: effort,
      compact: effort ? `${harnessName} · ${effort}` : harnessName,
      accessibilityLabel: candidate.label,
    };
  }

  const secondary = effort ? `${harnessName} · ${effort}` : harnessName;
  const compact = `${harnessName} · ${cleanModel}`;
  return {
    blinded: false,
    letter,
    primary: cleanModel,
    secondary,
    compact,
    accessibilityLabel: candidate.label,
  };
}
