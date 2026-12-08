import {
  DesignCore,
  type RaceCandidate,
  type RaceCandidateStatus,
  type RaceSession,
  type RaceSlotInput,
} from "lane/core";

import type { AcpHarness } from "./acp";

export type { RaceCandidate, RaceCandidateStatus, RaceSession, RaceSlotInput };

export function nativeRaceList(slug: string): RaceSession[] {
  return DesignCore.raceList(slug);
}

export function nativeRaceStart(
  slug: string,
  prompt: string,
  harnesses: AcpHarness[],
): RaceSession {
  return DesignCore.raceStart(slug, prompt, harnesses);
}

export function nativeRaceStartSlots(
  slug: string,
  prompt: string,
  slots: RaceSlotInput[],
): Promise<RaceSession> {
  return Promise.resolve(DesignCore.raceStartSlots(slug, prompt, slots));
}

export function nativeRaceRunCandidates(
  slug: string,
  raceId: string,
  autoApprove = true,
): Promise<RaceSession> {
  return Promise.resolve(DesignCore.raceRunCandidates(slug, raceId, autoApprove));
}

export function nativeRacePromoteWinner(
  slug: string,
  raceId: string,
  candidateId: string,
): Promise<RaceSession> {
  return Promise.resolve(DesignCore.racePromoteWinner(slug, raceId, candidateId));
}

export function nativeRaceMove(slug: string, raceId: string, x: number, y: number): RaceSession {
  return DesignCore.raceMove(slug, raceId, x, y);
}

export function nativeRaceDiscard(slug: string, raceId: string): Promise<boolean> {
  return Promise.resolve(DesignCore.raceDiscard(slug, raceId));
}
