import { glassStyle } from "../ui/glass";
import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, token, View, windowSize, type ScrollRef } from "nsh";
import { Button, Input } from "nsh/base";
import type { AcpHarness } from "../bridge/acp";
import {
  activeAcpHarness,
  activeAgentModel,
  activeReasoningEffort,
  agentHarnessLabel,
  agentModelKey,
  effortsForHarness,
  favoriteAgentModels,
  formatCustomHarnessBadge,
  harnessIconId,
  isAutoApproveEnabled,
  isCatalogLoading,
  isCatalogRefreshing,
  isFavoriteModel,
  modelsForHarness,
  pickerHarnesses,
  prewarmHarnessCatalogs,
  refreshHarnessModels,
  setActiveAcpHarness,
  setActiveAgentModel,
  setActiveReasoningEffort,
  setAutoApprove,
  toggleFavoriteModel,
} from "../store";
import { formatShortcut, HarnessIcon, UiIcon, UiIconButton, UiPopover, toolTooltip } from "../ui";
import { StarIcon } from "../ui/Icons";
import { formatCompactModelName } from "./model-label";

const APPROVAL_OPTIONS = [
  { id: "ask", enabled: false, label: "Ask for approval" },
  { id: "auto", enabled: true, label: "Auto-approve" },
];

export function HarnessBadgeIcon(props: {
  harness: string;
  badge?: string | null;
  compact?: boolean;
  badgeTestID?: string;
}) {
  return (
    <View
      class={
        props.compact
          ? "relative size-6 shrink-0 items-center justify-center"
          : "relative size-8 shrink-0 items-center justify-center"
      }
    >
      <HarnessIcon harness={props.harness} size={props.compact ? 15 : 18} />
      <If when={props.badge}>
        {(badge) => (
          <View
            testID={props.badgeTestID}
            class={
              props.compact
                ? "absolute -bottom-0.5 -right-0.5 rounded-full bg-card px-0.5"
                : "absolute bottom-0 right-0 rounded-full bg-card px-0.5"
            }
          >
            <Text
              class={`text-muted-foreground line-clamp-1 font-[${token("weight-emphasis")}]`}
              style={
                props.compact
                  ? { fontSize: 8.5, lineHeight: 10 }
                  : { fontSize: 9.5, lineHeight: 12 }
              }
            >
              {badge()}
            </Text>
          </View>
        )}
      </If>
    </View>
  );
}

export function ChatModelPicker(props: {
  slug: string;
  docked: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const hoveredModelKey = signal<string | null>(null);
  const hoveredStarKey = signal<string | null>(null);
  const modelSearch = signal("");
  const railFilter = signal<AcpHarness>(activeAcpHarness());
  const overflowOpen = signal(false);
  const approvalOpen = signal(false);
  let resultsScroll: ScrollRef | undefined;
  const pickerWidth = () => Math.max(0, Math.min(420, windowSize().width - 24));
  const pickerBottom = () => Math.min(84, Math.max(12, windowSize().height - 280));
  const pickerHeight = () => Math.max(0, Math.min(420, windowSize().height - pickerBottom() - 18));
  const harnessTabs = computed(() => {
    const harnesses = pickerHarnesses();
    // Reserve the favorites button, header padding, and the refresh and close actions.
    const capacity = Math.max(1, Math.floor((pickerWidth() - 80) / 36) - 1);
    if (harnesses.length <= capacity) return { visible: harnesses, overflow: [] };
    const visibleCount = Math.max(0, capacity - 1);
    const visible = harnesses.slice(0, visibleCount);
    const active = harnesses.find((harness) => harness.id === railFilter());
    if (active && visibleCount > 0 && !visible.includes(active)) visible[visibleCount - 1] = active;
    return { visible, overflow: harnesses.filter((harness) => !visible.includes(harness)) };
  });

  const chooseHarness = (harness: AcpHarness) => {
    railFilter.set(harness);
    overflowOpen.set(false);
    resultsScroll?.scrollTo({ y: 0, animated: false });
    setActiveAcpHarness(harness, props.slug);
  };

  const triggerModelDiscovery = () => {
    prewarmHarnessCatalogs(props.slug);
  };

  const filteredModels = () => {
    const q = modelSearch().trim().toLowerCase();
    const rf = railFilter();
    const source = rf === "favorites" ? favoriteAgentModels() : modelsForHarness(rf);
    if (!q) return source;
    return source.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q) ||
        m.harness.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q),
    );
  };

  effect(() => {
    const visible = pickerHarnesses();
    const current = railFilter();
    if (current !== "favorites" && !visible.some((h) => h.id === current)) {
      const next = visible.find((h) => h.id === activeAcpHarness())?.id ?? visible[0]?.id ?? "favorites";
      railFilter.set(next);
    }
  });

  effect(() => {
    if (!props.open) return;
    modelSearch.set("");
    overflowOpen.set(false);
    approvalOpen.set(false);
    const visible = untracked(pickerHarnesses);
    if (untracked(railFilter) !== "favorites") {
      const active = untracked(activeAcpHarness);
      railFilter.set(visible.find((h) => h.id === active)?.id ?? visible[0]?.id ?? "favorites");
    }
    untracked(triggerModelDiscovery);
    try {
      const bindings: Record<string, () => void> = {
        escape: () => {
          if (approvalOpen()) approvalOpen.set(false);
          else if (overflowOpen()) overflowOpen.set(false);
          else props.onClose();
        },
      };
      for (let i = 1; i <= 8; i += 1) {
        const idx = i - 1;
        bindings[`mod+${i}`] = () => {
          const list = filteredModels();
          const chosen = list[idx];
          if (chosen) {
            setActiveAgentModel(chosen);
            props.onClose();
          }
        };
      }
      const unbind = keymap.bind(bindings, { overFocused: true });
      cleanup(() => unbind());
    } catch (err) {
      console.warn("Could not register model picker shortcuts", err);
    }
  });

  const showCatalogLoading = () => {
    const harness = railFilter();
    return harness !== "favorites" && isCatalogLoading(harness) && filteredModels().length <= 1;
  };

  return (
    <If when={props.open}>
      <View
        testID="chat-model-backdrop"
        accessibilityLabel="Dismiss model picker"
        focusable={false}
        onPressDown={() => props.onClose()}
        onPress={() => props.onClose()}
        class="absolute z-55 inset-0"
      />
      <View
        testID="chat-model-popover"
        focusable={false}
        onPressDown={() => {}}
        class="min-h-0 border absolute z-60 rounded-xl corner-squircle shadow-md"
        style={{
          ...glassStyle(),
          left: props.docked ? 12 : undefined,
          right: props.docked ? undefined : 12,
          bottom: pickerBottom(),
          width: pickerWidth(),
          height: pickerHeight(),
        }}
      >
        <View class="h-12 shrink-0 flex-row items-center gap-2 border-b border-hairline px-2">
          <View testID="chat-harness-tabs" class="flex-1 min-w-0 flex-row items-center gap-1">
            <Button
              testID="chat-rail-favorites"
              accessibilityLabel="Favorites"
              tooltip={toolTooltip("Favorites", "top")}
              selected={railFilter() === "favorites"}
              onPress={() => {
                railFilter.set("favorites");
                resultsScroll?.scrollTo({ y: 0, animated: false });
              }}
              class="size-8 shrink-0 items-center justify-center rounded-md hover:bg-field selected:bg-selection-row"
            >
              <StarIcon size={16} filled tone={railFilter() === "favorites" ? "accent" : "icon-muted"} />
            </Button>
            <Each of={harnessTabs().visible} key={(harness) => harness.id}>
              {(harness) => (
                <Button
                  accessibilityLabel={harness().label}
                  tooltip={toolTooltip(harness().label, "top")}
                  selected={railFilter() === harness().id}
                  onPress={() => chooseHarness(harness().id)}
                  class="size-8 shrink-0 items-center justify-center rounded-md hover:bg-field selected:bg-selection-row"
                >
                  <HarnessBadgeIcon
                    harness={harnessIconId(harness().id)}
                    badge={harness().custom ? formatCustomHarnessBadge(harness().label, harness().icon) : null}
                  />
                </Button>
              )}
            </Each>
            <If when={harnessTabs().overflow.length > 0}>
              <UiPopover
                open={overflowOpen()}
                onOpenChange={({ open }) => overflowOpen.set(open)}
                placement="bottom"
                align="end"
                offset={4}
                popupClass="border p-1 shadow-md rounded-lg corner-squircle"
                popupStyle={{ width: Math.min(240, pickerWidth() - 16) }}
                trigger={
                  <Button accessibilityLabel="More agents" class="size-8 shrink-0 items-center justify-center rounded-md hover:bg-field">
                    <UiIcon name="ChevronDown" size={14} tone="icon-muted" />
                  </Button>
                }
              >
                <Scroll testID="chat-harness-overflow" class="max-h-52.5">
                  <Each of={harnessTabs().overflow} key={(harness) => harness.id}>
                    {(harness) => (
                      <Button
                        accessibilityLabel={harness().label}
                        onPress={() => chooseHarness(harness().id)}
                        class="h-8 min-w-0 flex-row items-center gap-2 rounded-md px-2 hover:bg-field"
                      >
                        <HarnessIcon harness={harnessIconId(harness().id)} size={16} />
                        <Text class="min-w-0 flex-1 text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">{harness().label}</Text>
                        <If when={railFilter() === harness().id}>
                          <UiIcon name="Check" size={12} tone="accent" />
                        </If>
                      </Button>
                    )}
                  </Each>
                </Scroll>
              </UiPopover>
            </If>
          </View>
          <View class="shrink-0 flex-row items-center gap-0.5">
            <UiIconButton
              icon="RefreshCw"
              size={12}
              accessibilityLabel="Refresh models"
              tooltip="Refresh models"
              disabled={isCatalogRefreshing(railFilter() === "favorites" ? null : railFilter())}
              onPress={() => refreshHarnessModels(props.slug, railFilter() === "favorites" ? null : railFilter())}
            />
            <UiIconButton
              icon="X"
              size={12}
              accessibilityLabel="Close model picker"
              onPress={() => props.onClose()}
            />
          </View>
        </View>

        <View class="flex-1 min-h-0 gap-1.5 px-2.5 pb-1.5 pt-1.5">
          <View class="h-9 shrink-0 flex-row items-center gap-2 border-b border-hairline px-1.5 focus-within:border-ring">
            <UiIcon name="Search" size={15} tone="icon-muted" />
            <Input
              autoFocus
              accessibilityLabel="Search models"
              placeholder="Search models…"
              value={modelSearch()}
              onChange={({ value }) => {
                modelSearch.set(value);
                resultsScroll?.scrollTo({ y: 0, animated: false });
              }}
              class="h-full min-w-0 flex-1 bg-transparent text-foreground text-(--type-body-size)/(--type-body-leading)"
            />
          </View>
          <If
            when={showCatalogLoading()}
          >
            <Text
              class="px-1 text-muted-foreground text-(--type-control-size)/(--type-control-leading)"
            >
              Loading models…
            </Text>
          </If>
          <Scroll testID="chat-model-list-scroll" ref={(ref) => { resultsScroll = ref; }} class="flex-1 min-h-0">
            <View class="gap-0.5">
              <If when={!showCatalogLoading() && filteredModels().length === 0}>
                <View class="px-2 py-6 items-center gap-1">
                  <Text
                    class="text-foreground text-center text-(--type-control-size)/(--type-control-leading)"
                  >
                      {railFilter() === "favorites" && !modelSearch().trim() ? "No favorite models yet" : "No matching models"}
                  </Text>
                    <If when={railFilter() === "favorites" && !modelSearch().trim()}>
                      <Text class="text-muted-foreground text-center text-(--type-caption-size)/(--type-caption-leading)">
                        Star a model to add it here.
                      </Text>
                    </If>
                </View>
              </If>
              <Each of={filteredModels()} key={agentModelKey}>
                {(model, idx) => {
                  const key = () => agentModelKey(model());
                  const isSelected = () =>
                    agentModelKey(activeAgentModel()) === key();
                  const isFav = () => isFavoriteModel(model());
                  const isRowHovered = () => hoveredModelKey() === key();
                  const isStarHovered = () => hoveredStarKey() === key();
                  const showStar = () => isFav() || isRowHovered();

                  return (
                    <View
                      onMouseEnter={() => hoveredModelKey.set(key())}
                      onMouseLeave={() => {
                        if (hoveredModelKey() === key()) {
                          hoveredModelKey.set(null);
                        }
                      }}
                      class="h-8 flex-row items-center justify-between gap-1.5 px-2 rounded-md corner-squircle"
                      classList={{
                        "bg-selection-row": isSelected(),
                        "hover:bg-field": !isSelected(),
                      }}
                    >
                      <Button
                        onPress={() => {
                          setActiveAgentModel(model());
                          props.onClose();
                        }}
                        class="flex-1 min-w-0 h-full flex-row items-center gap-1.5 bg-transparent"
                      >
                        <View class="w-5 shrink-0 items-center justify-center">
                          <HarnessIcon
                            harness={harnessIconId(model().harness)}
                            size={17}
                          />
                        </View>
                        <Text
                          class={`shrink min-w-0 text-left text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token(isSelected() ? "weight-emphasis" : "weight-regular")}]`}
                          classList={{ "text-accent": isSelected(), "text-foreground": !isSelected() }}
                        >
                          {model().label}
                        </Text>
                        <If when={isSelected()}>
                          <View class="shrink-0 items-center justify-center">
                            <UiIcon name="Check" size={11} tone="accent" />
                          </View>
                        </If>
                        <View class="flex-1" />
                      </Button>
                      <View class="shrink-0 flex-row items-center gap-1">
                        <Button
                          accessibilityLabel={
                            isFav()
                              ? `Remove ${model().label} from favorites`
                              : `Favorite ${model().label}`
                          }
                          onMouseEnter={() => hoveredStarKey.set(key())}
                          onMouseLeave={() => {
                            if (hoveredStarKey() === key()) {
                              hoveredStarKey.set(null);
                            }
                          }}
                          onPress={() => toggleFavoriteModel(model())}
                          class="size-5 shrink-0 items-center justify-center bg-transparent transition-opacity duration-150"
                          classList={{
                            "opacity-100": showStar(),
                            "opacity-0": !showStar(),
                          }}
                          style={{
                            pointerEvents: showStar() ? "auto" : "none",
                          }}
                        >
                          <StarIcon
                            size={11.5}
                            filled={isFav()}
                            tone={(() => {
                              if (isStarHovered()) return "foreground";
                              return isFav() ? "accent" : "icon-muted";
                            })()}
                          />
                        </Button>
                        <If when={idx() < 8}>
                          <View
                            class="bg-field border border-hairline px-1 py-0.5 rounded-sm corner-squircle"
                          >
                            <Text
                              class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
                            >
                              {formatShortcut(`mod+${idx() + 1}`)}
                            </Text>
                          </View>
                        </If>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </View>

        <View testID="chat-reasoning-controls" class="shrink-0 gap-2 border-t border-hairline px-3 py-2.5">
          <View class="min-w-0 flex-row items-center justify-between gap-2 px-0.5">
            <Text class="shrink-0 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">Reasoning</Text>
            <Text class="min-w-0 shrink text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
              {formatCompactModelName(activeAgentModel().label, { harnessLabel: agentHarnessLabel(activeAcpHarness()) })}
            </Text>
          </View>
          <Scroll class="rounded-lg bg-field max-h-17.5">
            <View class="flex-row flex-wrap gap-0.5 p-0.5">
              <Each of={effortsForHarness(activeAcpHarness())} key={(effort) => effort.id}>
                {(effort) => (
                  <Button
                    accessibilityLabel={effort().label}
                    selected={activeReasoningEffort() === effort().id}
                    onPress={() => setActiveReasoningEffort(effort().id)}
                    class="h-7 grow shrink-0 items-center justify-center rounded-md border border-transparent px-2"
                    classList={{
                      "bg-card border-hairline": activeReasoningEffort() === effort().id,
                      "bg-transparent hover:bg-muted/60": activeReasoningEffort() !== effort().id,
                    }}
                  >
                    <Text
                      classList={{ "text-foreground": activeReasoningEffort() === effort().id, "text-muted-foreground": activeReasoningEffort() !== effort().id }}
                      class={`text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token(activeReasoningEffort() === effort().id ? "weight-emphasis" : "weight-regular")}]`}
                    >
                      {effort().label}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </Scroll>
        </View>
        <View class="shrink-0 flex-row items-center justify-end border-t border-hairline px-2.5 py-1.5">
          <UiPopover
            open={approvalOpen()}
            onOpenChange={({ open }) => approvalOpen.set(open)}
            placement="top"
            align="end"
            offset={4}
            popupClass="border p-1 shadow-md w-49.5 rounded-lg corner-squircle"
            trigger={
              <Button
                testID="chat-approval-trigger"
                accessibilityLabel={isAutoApproveEnabled() ? "File writes: Auto-approve" : "File writes: Ask for approval"}
                class="h-7 min-w-0 flex-row items-center gap-1.5 rounded-md px-2 hover:bg-field"
              >
                <UiIcon name="Lock" size={13} tone="icon-muted" />
                <Text class="min-w-0 shrink text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                  {isAutoApproveEnabled() ? "Auto-approve" : "Ask for approval"}
                </Text>
                <UiIcon name="ChevronDown" size={12} tone="icon-muted" />
              </Button>
            }
          >
            <Text class="px-2 py-1 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">File writes</Text>
            <Each of={APPROVAL_OPTIONS} key={(option) => option.id}>
              {(option) => (
                <Button
                  testID={`chat-approval-${option().id}`}
                  selected={isAutoApproveEnabled() === option().enabled}
                  onPress={() => {
                    if (setAutoApprove(option().enabled)) approvalOpen.set(false);
                  }}
                  class="h-8 flex-row items-center justify-between gap-2 rounded-md px-2 hover:bg-field selected:bg-selection-row"
                >
                  <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">{option().label}</Text>
                  <If when={isAutoApproveEnabled() === option().enabled}>
                    <UiIcon name="Check" size={12} tone="accent" />
                  </If>
                </Button>
              )}
            </Each>
          </UiPopover>
        </View>
      </View>
    </If>
  );
}
