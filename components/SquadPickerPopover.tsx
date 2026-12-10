import { cleanup, effect, keymap, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import { glassStyle } from "../ui/glass";
import {
  addSquadSlot,
  agentHarnessLabel,
  configuredSquadSlots,
  customHarnessBadge,
  discoverHarnessModels,
  effortsForHarness,
  harnessIconId,
  isSquadModeEnabled,
  modelsForHarness,
  pickerHarnesses,
  removeSquadSlot,
  resetSquadSlots,
  setSquadModeEnabled,
  setSquadSlotEffort,
  setSquadSlotHarness,
  setSquadSlotModel,
} from "../store";
import { toolTooltip, UiIcon, UiIconButton, SQUIRCLE } from "../ui";
import { HarnessBadgeIcon } from "./ChatModelPicker";
import { formatCompactEffortLabel, formatCompactModelName } from "./model-label";

export function SquadPickerPopover(props: {
  slug: string;
  docked: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const editingSlotIndex = signal<number | null>(null);
  const hoveredRow = signal<string | null>(null);

  effect(() => {
    if (!props.open) {
      editingSlotIndex.set(null);
      hoveredRow.set(null);
      return;
    }
    untracked(() => {
      for (const slot of configuredSquadSlots()) {
        discoverHarnessModels(props.slug, slot.harness);
      }
    });
    try {
      const unbind = keymap.bind(
        {
          escape: () => {
            if (editingSlotIndex() !== null) editingSlotIndex.set(null);
            else props.onClose();
          },
        },
        { overFocused: true },
      );
      cleanup(() => unbind());
    } catch {
    }
  });

  const harnesses = () => pickerHarnesses().filter((h) => h.enabled !== false);
  const slots = () => configuredSquadSlots();
  const activeSlot = () => {
    const idx = editingSlotIndex();
    if (idx === null) return null;
    return slots()[idx] ?? null;
  };

  const popoverHeight = () => {
    const maxH = Math.max(260, windowSize().height - 150);
    if (editingSlotIndex() !== null) {
      return Math.min(maxH, 384);
    }
    // Header (44) + rows (52 each) + footer (40) + outer padding
    return Math.min(maxH, 92 + slots().length * 54);
  };

  const slotSubtitleParts = (harness: string, modelId: string, effort: string) => {
    const model = formatCompactModelName(modelId, {
      harnessLabel: agentHarnessLabel(harness),
      catalogModels: modelsForHarness(harness),
    });
    const effortLabel = formatCompactEffortLabel(effort, effortsForHarness(harness));
    return { model, effortLabel };
  };

  const shortEffortLabel = (id: string, label: string) => {
    if (id === "default") return "Auto";
    if (id === "medium") return "Med";
    return label;
  };

  return (
    <If when={props.open}>
      <View
        testID="chat-squad-backdrop"
        accessibilityLabel="Dismiss squad picker"
        focusable={false}
        onPressDown={() => props.onClose()}
        onPress={() => props.onClose()}
        class="absolute z-55 inset-0"
      />
      <View
        testID="chat-squad-popover"
        focusable={false}
        onPressDown={() => {}}
        class={`min-h-0 border absolute z-60 rounded-xl ${SQUIRCLE} shadow-md overflow-hidden`}
        style={{
          ...glassStyle(),
          left: props.docked ? 12 : undefined,
          right: props.docked ? undefined : 12,
          bottom: 112,
          width: 336,
          height: popoverHeight(),
        }}
      >
        <If
          when={activeSlot()}
          else={
            /* ── Roster View (clean flat list, zero nested card clutter) ── */
            <View class="flex-1 min-h-0">
              <View class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-b border-hairline px-3">
                <Text
                  class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}
                >
                  Parallel Squad
                </Text>

                <View class="flex-row items-center gap-1.5 shrink-0">
                  <Button
                    testID="squad-reset-btn"
                    accessibilityLabel="Reset squad to defaults"
                    onPress={() => resetSquadSlots()}
                    class="h-6 px-2 rounded-md bg-transparent hover:bg-muted items-center justify-center"
                  >
                    <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                      Reset
                    </Text>
                  </Button>
                  <Button
                    testID="squad-enable-toggle"
                    accessibilityLabel={isSquadModeEnabled() ? "Turn Squad off" : "Turn Squad on"}
                    onPress={() => setSquadModeEnabled(!isSquadModeEnabled())}
                    class="h-6 px-2.5 rounded-full items-center justify-center"
                    classList={{
                      "bg-accent": isSquadModeEnabled(),
                      "bg-field hover:bg-muted": !isSquadModeEnabled(),
                    }}
                  >
                    <Text
                      class={`text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}
                      classList={{
                        "text-white": isSquadModeEnabled(),
                        "text-muted-foreground": !isSquadModeEnabled(),
                      }}
                    >
                      {isSquadModeEnabled() ? "ON" : "OFF"}
                    </Text>
                  </Button>
                </View>
              </View>

              <Scroll class="flex-1 min-h-0" contentClass="py-1 px-1.5 gap-0.5">
                <Each of={slots()} key={(s) => s.id}>
                  {(slot, idx) => (
                    <View
                      class={`h-[50px] flex-row items-center gap-2 px-2 rounded-lg ${SQUIRCLE}`}
                      classList={{ "bg-muted": hoveredRow() === slot().id }}
                      onMouseEnter={() => hoveredRow.set(slot().id)}
                      onMouseLeave={() => {
                        if (hoveredRow() === slot().id) hoveredRow.set(null);
                      }}
                    >
                      <Button
                        testID={`squad-slot-${idx()}`}
                        accessibilityLabel={`Configure Player ${idx() + 1}`}
                        onPress={() => {
                          editingSlotIndex.set(idx());
                          discoverHarnessModels(props.slug, slot().harness);
                        }}
                        class="flex-1 min-w-0 h-full flex-row items-center gap-2.5 bg-transparent"
                      >
                        <View
                          class="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: slot().color }}
                        />
                        <HarnessBadgeIcon
                          harness={harnessIconId(slot().harness)}
                          badge={customHarnessBadge(slot().harness)}
                          compact
                        />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text
                              class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}] line-clamp-1`}
                            >
                              {agentHarnessLabel(slot().harness)}
                            </Text>
                            <Text class="text-muted-foreground text-[10px] leading-[12px] tabular-nums">
                              {`P${idx() + 1}`}
                            </Text>
                          </View>
                          {(() => {
                            const sub = () => slotSubtitleParts(slot().harness, slot().model, slot().effort);
                            return (
                              <View class="flex-row items-center gap-1.5 min-w-0">
                                <Text class="min-w-0 shrink text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                  {sub().model}
                                </Text>
                                <If when={Boolean(sub().effortLabel)}>
                                  <Text class="shrink-0 text-muted-foreground/60 text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                    {sub().effortLabel ?? ""}
                                  </Text>
                                </If>
                              </View>
                            );
                          })()}
                        </View>
                        <UiIcon name="ChevronRight" size={12} tone="icon-muted" />
                      </Button>

                      <If when={slots().length > 2}>
                        <UiIconButton
                          icon="X"
                          size={11}
                          class="size-5 shrink-0 hover:bg-field rounded-md"
                          accessibilityLabel={`Remove Player ${idx() + 1}`}
                          onPress={() => removeSquadSlot(idx())}
                        />
                      </If>
                    </View>
                  )}
                </Each>
              </Scroll>

              <View class="h-10 shrink-0 flex-row items-center justify-between border-t border-hairline px-3">
                <If
                  when={slots().length < 4}
                  else={
                    <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                      Max 4 players
                    </Text>
                  }
                >
                  <Button
                    testID="squad-add-player"
                    accessibilityLabel="Add player to squad"
                    onPress={() => {
                      const nextIdx = slots().length;
                      addSquadSlot();
                      editingSlotIndex.set(nextIdx);
                    }}
                    class="h-6.5 px-2 -ml-1 rounded-md bg-transparent hover:bg-muted flex-row items-center gap-1"
                  >
                    <UiIcon name="Plus" size={11.5} tone="accent" />
                    <Text class="text-accent text-(--type-caption-size)/(--type-caption-leading) font-medium">
                      Add player
                    </Text>
                  </Button>
                </If>
                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
                  {`${slots().length} players · 1 per screen`}
                </Text>
              </View>
            </View>
          }
        >
          {/* ── Drill-In Player Editor (Icon Rail + Flat Model List + Segmented Effort Bar) ── */}
          {(slot) => {
            const idx = () => editingSlotIndex() ?? 0;
            const availableModels = () => modelsForHarness(slot().harness);
            const efforts = () => effortsForHarness(slot().harness);

            return (
              <View class="flex-1 min-h-0">
                {/* Back header */}
                <View class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-b border-hairline px-2">
                  <Button
                    testID="squad-editor-back"
                    accessibilityLabel="Back to squad roster"
                    onPress={() => editingSlotIndex.set(null)}
                    class="h-7 px-1.5 rounded-md bg-transparent hover:bg-muted flex-row items-center gap-1.5"
                  >
                    <UiIcon name="ChevronLeft" size={13} tone="icon-muted" />
                    <View
                      class="size-2 rounded-full shrink-0"
                      style={{ backgroundColor: slot().color }}
                    />
                    <Text
                      class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}
                    >
                      {`Player ${idx() + 1} · ${agentHarnessLabel(slot().harness)}`}
                    </Text>
                  </Button>

                  <Button
                    onPress={() => editingSlotIndex.set(null)}
                    class="h-6 px-2 rounded-md bg-transparent hover:bg-muted items-center justify-center"
                  >
                    <Text class="text-accent text-(--type-caption-size)/(--type-caption-leading) font-medium">
                      Done
                    </Text>
                  </Button>
                </View>

                {/* Harness icon rail — matches ChatModelPicker cleanly */}
                <View class="h-11 shrink-0 flex-row items-center gap-1 border-b border-hairline px-2">
                  <Each of={harnesses()} key={(h) => h.id}>
                    {(h) => {
                      const selected = () => slot().harness === h().id;
                      return (
                        <Button
                          accessibilityLabel={agentHarnessLabel(h().id)}
                          tooltip={toolTooltip(agentHarnessLabel(h().id), "top")}
                          selected={selected()}
                          onPress={() => setSquadSlotHarness(idx(), h().id, props.slug)}
                          class="size-8 shrink-0 items-center justify-center rounded-md hover:bg-field selected:bg-selection-row"
                        >
                          <HarnessBadgeIcon
                            harness={harnessIconId(h().id)}
                            badge={customHarnessBadge(h().id)}
                          />
                        </Button>
                      );
                    }}
                  </Each>
                </View>

                {/* Flat scrollable model list */}
                <Scroll class="flex-1 min-h-0" contentClass="py-1.5 px-2 gap-0.5">
                  <Each of={availableModels()} key={(m) => m.id}>
                    {(model) => {
                      const selected = () => slot().model === model().id;
                      return (
                        <Button
                          onPress={() => setSquadSlotModel(idx(), model().id)}
                          class={`h-8 px-2.5 rounded-lg ${SQUIRCLE} flex-row items-center justify-between gap-2`}
                          classList={{
                            "bg-selection-row": selected(),
                            "bg-transparent hover:bg-muted": !selected(),
                          }}
                        >
                          <Text
                            class="flex-1 min-w-0 text-left text-(--type-control-size)/(--type-control-leading) line-clamp-1"
                            classList={{
                              "text-foreground font-medium": selected(),
                              "text-muted-foreground": !selected(),
                            }}
                          >
                            {model().label}
                          </Text>
                          <If when={selected()}>
                            <UiIcon name="Check" size={12} tone="accent" />
                          </If>
                        </Button>
                      );
                    }}
                  </Each>
                </Scroll>

                {/* Segmented Effort control pinned cleanly at bottom */}
                <View class="shrink-0 border-t border-hairline px-3 py-2 flex-row items-center justify-between gap-2">
                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) shrink-0">
                    Effort
                  </Text>
                  <View class={`flex-1 min-w-0 flex-row items-center bg-field p-0.5 rounded-lg ${SQUIRCLE}`}>
                    <Each of={efforts()} key={(e) => e.id}>
                      {(effort) => {
                        const selected = () => (slot().effort || "default") === effort().id;
                        return (
                          <Button
                            onPress={() => setSquadSlotEffort(idx(), effort().id)}
                            class="flex-1 h-6 rounded-md items-center justify-center px-1"
                            classList={{
                              "bg-card shadow-xs": selected(),
                              "bg-transparent hover:bg-muted/60": !selected(),
                            }}
                          >
                            <Text
                              class="text-[11px] leading-[13px] line-clamp-1"
                              classList={{
                                "text-foreground font-medium": selected(),
                                "text-muted-foreground": !selected(),
                              }}
                            >
                              {shortEffortLabel(effort().id, effort().label)}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </View>
            );
          }}
        </If>
      </View>
    </If>
  );
}
