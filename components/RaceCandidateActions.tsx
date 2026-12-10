import { type MouseEvent, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import type { RaceCandidate, RaceSession } from "../bridge/race";
import { canPromoteRaceCandidate, playRaceCandidate, promoteRaceWinnerForProject } from "../store";
import { UiIcon, UiIconButton, toolTooltip } from "../ui";
import { formatCandidateDisplay } from "./race-format";

const CAP = "text-(--type-caption-size)/(--type-caption-leading)";

export function RaceCandidateActions(props: {
  slug: string;
  race: RaceSession;
  candidate: RaceCandidate;
  index?: number;
  onCanvas?: boolean;
  compact?: boolean;
  onHoverTooltip?: (text: string, e: MouseEvent, buttonSize: number) => void;
  onLeaveTooltip?: () => void;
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
  const useCustomTooltip = () => Boolean(props.onHoverTooltip);
  const promoteTip = () => (switching() ? "Switch workspace to this contender" : "Promote to canvas");

  // Keep both canvas headers and Race Board rows borderless and quiet.
  const iconChrome = props.onCanvas
    ? "size-5.5 rounded-md hover:bg-field"
    : "size-6 rounded-md hover:bg-field";
  const buttonChrome = props.onCanvas
    ? "h-5.5 flex-row items-center gap-1 rounded-md px-1.5 active:scale-[0.97] hover:bg-selection-row disabled:opacity-40"
    : "h-6 w-[62px] flex-row items-center justify-center rounded-md px-2 active:scale-[0.97] hover:bg-field disabled:opacity-35";

  return (
    <View class="shrink-0 flex-row items-center gap-0.5">
      <UiIconButton
        icon="Play"
        size={11}
        variant="ghost"
        accessibilityLabel={`Play ${labelForA11y()} live`}
        tooltip={useCustomTooltip() ? undefined : "Preview live"}
        disabled={!canPlay()}
        onMouseEnter={useCustomTooltip() ? (e) => props.onHoverTooltip?.("Preview live", e, 22) : undefined}
        onMouseLeave={useCustomTooltip() ? () => props.onLeaveTooltip?.() : undefined}
        onPress={() => {
          props.onLeaveTooltip?.();
          playRaceCandidate({
            raceId: props.race.raceId,
            candidateId: props.candidate.candidateId,
            label: labelForA11y(),
          });
        }}
        class={iconChrome}
      />
      <If
        when={!isActive()}
        else={
          <If when={!props.onCanvas}>
            <View class="h-6 w-[62px] shrink-0 items-center justify-center px-2">
              <Text
                class={`text-live ${CAP} font-[${token("weight-emphasis")}]`}
                accessibilityLiveRegion="polite"
              >
                Active
              </Text>
            </View>
          </If>
        }
      >
        <If
          when={props.compact}
          else={
            <Button
              testID="race-promote"
              accessibilityLabel={actionLabel()}
              tooltip={useCustomTooltip() ? undefined : toolTooltip(promoteTip())}
              disabled={!canPromote()}
              onPress={() => {
                props.onLeaveTooltip?.();
                void promoteRaceWinnerForProject(props.slug, props.race.raceId, props.candidate.candidateId);
              }}
              class={buttonChrome}
            >
              <If when={Boolean(props.onCanvas)}>
                <UiIcon name="Check" size={11} tone="icon" />
              </If>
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
            tooltip={useCustomTooltip() ? undefined : promoteTip()}
            disabled={!canPromote()}
            onMouseEnter={useCustomTooltip() ? (e) => props.onHoverTooltip?.(promoteTip(), e, 22) : undefined}
            onMouseLeave={useCustomTooltip() ? () => props.onLeaveTooltip?.() : undefined}
            onPress={() => {
              props.onLeaveTooltip?.();
              void promoteRaceWinnerForProject(props.slug, props.race.raceId, props.candidate.candidateId);
            }}
            class={iconChrome}
          />
        </If>
      </If>
    </View>
  );
}
