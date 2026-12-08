import { Text, token, View } from "nsh";
import { Button } from "nsh/base";
import type { RaceCandidate, RaceSession } from "../bridge/race";
import { canPromoteRaceCandidate, playRaceCandidate, promoteRaceWinnerForProject } from "../store";
import { UiIcon, UiIconButton } from "../ui";
import { formatCandidateDisplay } from "./race-format";

const CAP = "text-(--type-caption-size)/(--type-caption-leading)";

export function RaceCandidateActions(props: {
  slug: string;
  race: RaceSession;
  candidate: RaceCandidate;
  index?: number;
  onCanvas?: boolean;
  compact?: boolean;
}) {
  const isActive = () => props.race.winnerCandidateId === props.candidate.candidateId;
  const switching = () => props.race.status === "promoted";
  const display = () => formatCandidateDisplay(props.race, props.candidate, props.index ?? 0);
  const labelForA11y = () => display().accessibilityLabel;
  const action = () => (switching() ? "Switch" : "Promote");
  const actionLabel = () => (props.onCanvas
    ? action()
    : `${switching() ? "Switch to" : "Promote"} ${labelForA11y()}`);
  const canPlay = () => props.candidate.status !== "running" && props.candidate.status !== "failed";
  const canPromote = () => canPromoteRaceCandidate(props.race, props.candidate);

  // Canvas artboard headers stay frameless & quiet (zero puffy white pills); Race Board rows keep subtle keylines.
  const iconChrome = props.onCanvas
    ? "size-5.5 rounded-md hover:bg-field"
    : "size-6 rounded-md border border-hairline bg-card/90 hover:bg-field";
  const buttonChrome = props.onCanvas
    ? "h-5.5 flex-row items-center gap-1 rounded-md px-1.5 active:scale-[0.97] hover:bg-selection-row disabled:opacity-40"
    : "h-6 flex-row items-center gap-1 rounded-md border border-hairline bg-card/95 px-2 active:scale-[0.97] hover:bg-selection-row disabled:opacity-45";

  return (
    <View class="shrink-0 flex-row items-center gap-0.5">
      <UiIconButton
        icon="Play"
        size={11}
        variant="ghost"
        accessibilityLabel={`Play ${labelForA11y()} live`}
        tooltip="Preview live"
        disabled={!canPlay()}
        onPress={() => playRaceCandidate({
          raceId: props.race.raceId,
          candidateId: props.candidate.candidateId,
          label: labelForA11y(),
        })}
        class={iconChrome}
      />
      <If when={!isActive()}>
        <If
          when={props.compact}
          else={
            <Button
              testID="race-promote"
              accessibilityLabel={actionLabel()}
              disabled={!canPromote()}
              onPress={() => promoteRaceWinnerForProject(props.slug, props.race.raceId, props.candidate.candidateId)}
              class={buttonChrome}
            >
              <UiIcon name="Check" size={11} tone="icon" />
              <Text class={`text-foreground ${CAP} font-[${token("weight-emphasis")}]`}>
                {action()}
              </Text>
            </Button>
          }
        >
          <UiIconButton
            testID="race-promote"
            icon="Check"
            size={11}
            variant="ghost"
            accessibilityLabel={actionLabel()}
            tooltip={switching() ? "Switch workspace to this contender" : "Promote contender to canvas"}
            disabled={!canPromote()}
            onPress={() => promoteRaceWinnerForProject(props.slug, props.race.raceId, props.candidate.candidateId)}
            class={iconChrome}
          />
        </If>
      </If>
    </View>
  );
}
