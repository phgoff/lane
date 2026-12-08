import { View } from "nsh";
import type { RaceCandidate, RaceSession } from "../bridge/race";
import { canPromoteRaceCandidate, playRaceCandidate, promoteRaceWinnerForProject } from "../store";
import { UiIconButton } from "../ui";

export function RaceCandidateActions(props: {
  slug: string;
  race: RaceSession;
  candidate: RaceCandidate;
  onCanvas?: boolean;
}) {
  const isActive = () => props.race.winnerCandidateId === props.candidate.candidateId;
  const switching = () => props.race.status === "promoted";
  const action = () => switching() ? "Switch" : "Promote";
  const actionLabel = () => props.onCanvas
    ? action()
    : `${switching() ? "Switch to" : "Promote"} ${props.candidate.label}`;

  return (
    <View class="shrink-0 flex-row items-center gap-0.5 rounded-full border border-hairline bg-card/90 p-0.5">
      <UiIconButton
        icon="Play"
        size={11}
        variant="ghost"
        accessibilityLabel={`Play ${props.candidate.label} live`}
        tooltip="Preview candidate"
        disabled={props.candidate.status === "running" || props.candidate.status === "failed"}
        onPress={() => playRaceCandidate({
          raceId: props.race.raceId,
          candidateId: props.candidate.candidateId,
          label: props.candidate.label,
        })}
        class="size-5.5 rounded-full"
      />
      <If when={!isActive()}>
        <UiIconButton
          testID="race-promote"
          icon="Check"
          size={11}
          variant="ghost"
          accessibilityLabel={actionLabel()}
          tooltip={switching() ? "Use this candidate on canvas" : "Promote to canvas"}
          disabled={!canPromoteRaceCandidate(props.race, props.candidate)}
          onPress={() => promoteRaceWinnerForProject(props.slug, props.race.raceId, props.candidate.candidateId)}
          class="size-5.5 rounded-full"
        />
      </If>
    </View>
  );
}
