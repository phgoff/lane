import { glassStyle } from "../ui/glass";
import { cleanup, colorScheme, effect, Image, keymap, Scroll, signal, Text, token, View, windowSize } from "nsh";
import { Button, type SelectItem, Switch } from "nsh/base";
import type { AcpHarness } from "../bridge/acp";
import type { RaceSlotInput } from "../bridge/race";
import {
  REASONING_EFFORTS,
  activeFrameId,
  activePageId,
  agentHarnessLabel,
  archiveRaceForProject,
  closeRaceBoard,
  discardRaceForProject,
  discoverHarnessModels,
  effortsForHarness,
  exportRaceCardForProject,
  harnessIconId,
  isRaceArchived,
  modelForAcp,
  modelsForHarness,
  pickerHarnesses,
  projectBySlug,
  racesForProject,
  referencesForProject,
  restoreRaceForProject,
  runRaceCandidatesForProject,
  setRaceBlindModeForProject,
  startAndRunRaceSlotsForProject,
  startRaceSlotsForProject,
} from "../store";
import { raceThumbnailUrl } from "../store/snapshots";
import type { ReasoningEffort } from "../types";
import {
  HarnessIcon,
  UiButton,
  UiDivider,
  UiIcon,
  UiIconButton,
  UiInput,
  UiSegmented,
  UiSelect,
} from "../ui";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";
import { FrameWorkingIndicator } from "./FrameWorkingIndicator";
import { formatCompactModelName } from "./model-label";
import {
  formatCandidateAudit,
  formatCandidateDisplay,
  formatElapsedMs,
  isRaceBlinded,
  shortRacePrompt,
} from "./race-format";
import { RaceCandidateActions } from "./RaceCandidateActions";

interface DraftRaceSlot {
  id: string;
  harness: AcpHarness;
  model: string | null;
  effort: ReasoningEffort;
}

type RaceBoardTab = "runs" | "setup";

type RaceViewportMode = "auto" | "match" | "web-1440" | "web-1280" | "tablet" | "ios";

interface RaceViewportSpec {
  id: Exclude<RaceViewportMode, "auto" | "match">;
  label: string;
  device: "web" | "desktop" | "ios";
  profile: string;
  width: number;
  height: number;
}

const RACE_VIEWPORT_PRESETS: readonly RaceViewportSpec[] = [
  { id: "web-1440", label: "Desktop Web · 1440×900", device: "web", profile: "desktop-1440", width: 1440, height: 900 },
  { id: "web-1280", label: "Web · 1280×832", device: "web", profile: "web", width: 1280, height: 832 },
  { id: "tablet", label: "Tablet · 820×1180", device: "ios", profile: "ipad-air", width: 820, height: 1180 },
  { id: "ios", label: "iPhone · 393×852", device: "ios", profile: "iphone-15", width: 393, height: 852 },
];

const WEB_PROMPT_RE = /\b(web|website|webpage|web\s*app|desktop|landing\s*page|homepage|saas|dashboard|browser|1440|1280)\b/i;
const MOBILE_PROMPT_RE = /\b(ios|iphone|android|mobile\s*app|phone\s*app)\b/i;

function resolveAutoRaceViewport(
  prompt: string,
  screen: { width: number; height: number; device: string } | undefined,
  ref: { width: number; height: number } | undefined,
): RaceViewportSpec | null {
  if (!screen) return null;
  const isPortraitMobile = screen.device === "ios" && screen.height > screen.width * 1.25 && screen.width <= 520;
  if (!isPortraitMobile) return null;
  const asksWeb = WEB_PROMPT_RE.test(prompt) && !MOBILE_PROMPT_RE.test(prompt);
  const landscapeRef = Boolean(ref && ref.width >= ref.height * 1.2 && ref.width >= 600);
  if (asksWeb || landscapeRef) {
    return RACE_VIEWPORT_PRESETS[0];
  }
  return null;
}

function initialRaceDraftSlots(): DraftRaceSlot[] {
  const available = pickerHarnesses();
  return [
    {
      id: "slot-1",
      harness: available[0]?.id ?? "opencode",
      model: null,
      effort: "default",
    },
    {
      id: "slot-2",
      harness: available[1]?.id ?? available[0]?.id ?? "claude",
      model: null,
      effort: "default",
    },
  ];
}

function formatRaceSessionMeta(
  status: string,
  anyRunning: boolean,
  doneCount: number,
  totalCount: number,
): string {
  if (status === "promoted") return "Promoted";
  if (anyRunning) return `Running ${doneCount}/${totalCount}`;
  return `${totalCount} models`;
}

function formatRaceCandidateStatus(isActive: boolean, failed: boolean, running: boolean): string {
  if (isActive) return "Active";
  if (failed) return "Failed";
  return running ? "Working" : "Pending";
}

export function RaceBoard(props: {
  slug: string;
  leftOffset?: number;
  rightOffset?: number;
  onFocusRace?: (raceId: string) => void;
}) {
  const initialHasActive = racesForProject(props.slug).some(
    (race) => race.status !== "discarded" && !isRaceArchived(props.slug, race.raceId),
  );
  const activeTab = signal<RaceBoardTab>(initialHasActive ? "runs" : "setup");
  const minimized = signal(false);
  const archivedOpen = signal(false);
  const promptDraft = signal("Compare two layout options");
  const screenId = signal(activeFrameId());
  const referenceId = signal("");
  const viewportMode = signal<RaceViewportMode>("auto");
  const blindModeDraft = signal(false);

  effect(() => {
    try {
      const unbind = keymap.bind(
        { escape: () => closeRaceBoard() },
        { when: "always", overFocused: true },
      );
      cleanup(() => unbind());
    } catch {
    }
  });

  const screens = () =>
    (projectBySlug(props.slug)?.project.frames ?? []).filter((frame) => !frame.hidden);
  const targetScreen = () =>
    screens().find((frame) => frame.id === screenId()) ??
    screens().find((frame) => frame.page === activePageId()) ??
    screens()[0];
  const references = () =>
    referencesForProject(props.slug).filter((reference) => reference.src.trim());
  const reference = () => references().find((item) => item.id === referenceId());
  const resolvedViewport = (): RaceViewportSpec | null => {
    const mode = viewportMode();
    if (mode === "match") return null;
    if (mode === "auto") return resolveAutoRaceViewport(promptDraft(), targetScreen(), reference());
    return RACE_VIEWPORT_PRESETS.find((preset) => preset.id === mode) ?? null;
  };
  const viewportTriggerLabel = () => {
    const screen = targetScreen();
    const override = resolvedViewport();
    const mode = viewportMode();
    if (mode === "auto") {
      if (override) return `Auto · ${override.label}`;
      return screen ? `Auto · ${screen.width}×${screen.height}` : "Auto";
    }
    if (mode === "match") {
      return screen ? `Match screen · ${screen.width}×${screen.height}` : "Match screen";
    }
    return override?.label ?? "Auto";
  };
  const viewportItems = (): SelectItem[] => {
    const screen = targetScreen();
    const autoOverride = resolveAutoRaceViewport(promptDraft(), screen, reference());
    let autoTitle = "Auto";
    if (autoOverride) autoTitle = `Auto · ${autoOverride.label}`;
    else if (screen) autoTitle = `Auto · Match ${screen.width}×${screen.height}`;
    const matchTitle = screen ? `Match screen · ${screen.width}×${screen.height}` : "Match screen";
    return [
      { value: "auto", title: autoTitle },
      { value: "match", title: matchTitle },
      ...RACE_VIEWPORT_PRESETS.map((preset) => ({ value: preset.id, title: preset.label })),
    ];
  };

  let slotSeq = 3;
  const slots = signal<DraftRaceSlot[]>(initialRaceDraftSlots());

  const sessions = () =>
    racesForProject(props.slug).filter(
      (s) => s.status !== "discarded" && !isRaceArchived(props.slug, s.raceId),
    );
  const archivedSessions = () =>
    racesForProject(props.slug).filter(
      (s) => s.status !== "discarded" && isRaceArchived(props.slug, s.raceId),
    );

  const runningSummary = () => {
    const active = sessions();
    const totalCandidates = active.reduce((acc, s) => acc + s.candidates.length, 0);
    const doneCandidates = active.reduce(
      (acc, s) =>
        acc +
        s.candidates.filter((c) => c.status === "completed" || c.status === "promoted").length,
      0,
    );
    const anyRunning = active.some((s) => s.candidates.some((c) => c.status === "running"));
    if (anyRunning) return `Racing · ${doneCandidates}/${totalCandidates} done`;
    if (active.length > 0) {
      return `${active.length} ${active.length === 1 ? "race" : "races"} · ${doneCandidates}/${totalCandidates} ready`;
    }
    return "No active races";
  };

  const anyCandidateRunning = () =>
    sessions().some((s) => s.candidates.some((c) => c.status === "running"));

  const updateSlot = (id: string, patch: Partial<DraftRaceSlot>) => {
    slots.update((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const addSlot = () => {
    const used = new Set(slots().map((s) => s.harness));
    const nextHarness =
      pickerHarnesses().find((h) => !used.has(h.id))?.id ?? slots()[0].harness;
    const id = `slot-${slotSeq++}`;
    slots.update((prev) => [
      ...prev,
      { id, harness: nextHarness, model: null, effort: "default" },
    ]);
    discoverHarnessModels(props.slug, nextHarness);
  };

  const removeSlot = (id: string) => {
    if (slots().length <= 2) return;
    slots.update((prev) => prev.filter((s) => s.id !== id));
  };

  const buildRaceContext = (): { context: string; payload: RaceSlotInput[] } | null => {
    const prompt = promptDraft().trim();
    if (!prompt || slots().length < 2) return null;
    const payload: RaceSlotInput[] = slots().map((s) => {
      const chosenModel = s.model ?? modelsForHarness(s.harness)[0]?.id;
      return {
        harness: s.harness,
        model: chosenModel ? modelForAcp(s.harness, chosenModel) : null,
        effort: s.effort !== "default" ? s.effort : null,
      };
    });
    const screen = targetScreen();
    if (!screen) return null;
    const ref = reference();
    const vp = resolvedViewport();
    const vpLine = vp
      ? `Target viewport: ${vp.label} [${vp.device}/${vp.profile}] (${vp.width}x${vp.height}). Design specifically for this ${vp.width}x${vp.height} ${vp.device === "ios" ? "mobile/tablet" : "desktop web"} viewport, not a different device form factor.`
      : `Target viewport: ${screen.width}x${screen.height} [${screen.device}/${screen.profile}] (${screen.width}x${screen.height}).`;
    const context = [
      prompt,
      `Target screen: ${screen.title} [${screen.id}] (${screen.file}). Make changes to this screen. Keep other screens unchanged.`,
      vpLine,
      ref
        ? `Reference: ${ref.title} [${ref.id}] (${ref.src}). Inspect this reference with your image tools before editing. If you cannot view it, report that limitation instead of claiming a visual match.`
        : "No visual reference selected. Use the existing screen and shared design system.",
    ].join("\n\n");
    return { context, payload };
  };

  const launchRace = async () => {
    const built = buildRaceContext();
    if (!built) return;
    if (await startRaceSlotsForProject(props.slug, built.context, built.payload, blindModeDraft())) {
      activeTab.set("runs");
    }
  };

  const launchAndRunRace = async () => {
    const built = buildRaceContext();
    if (!built) return;
    const raceId = await startAndRunRaceSlotsForProject(props.slug, built.context, built.payload, blindModeDraft());
    if (raceId) {
      activeTab.set("runs");
      props.onFocusRace?.(raceId);
    }
  };

  const canvasLaneWidth = () => {
    const left = props.leftOffset ?? 12;
    const right = props.rightOffset ?? 12;
    const winW = windowSize().width || 1280;
    return Math.max(300, winW - left - right);
  };

  const cardWidth = () => Math.min(524, canvasLaneWidth());
  const cardHeight = () => {
    const winH = windowSize().height || 840;
    const maxH = Math.max(320, winH - 120);
    if (activeTab() === "setup") {
      const setupH = 456 + Math.max(0, slots().length - 2) * 34;
      return Math.min(setupH, maxH);
    }
    return Math.min(540, maxH);
  };

  return (
    <View
      class="absolute top-14 bottom-4 z-20 items-center pointer-events-none"
      style={{
        left: props.leftOffset ?? 12,
        right: props.rightOffset ?? 12,
      }}
    >
      <If
        when={!minimized()}
        else={
          <View
            testID="race-board-pill"
            class="pointer-events-auto flex-row items-center gap-2 rounded-full border pl-3 pr-1.5 py-1.5 shadow-md"
            style={glassStyle()}
          >
            <If
              when={anyCandidateRunning()}
              else={
                <View
                  class="size-2 rounded-full"
                  classList={{
                    "bg-live": sessions().length > 0,
                    "bg-muted-foreground": sessions().length === 0,
                  }}
                />
              }
            >
              <FrameWorkingIndicator active width={14} />
            </If>
            <Button
              accessibilityLabel="Expand Race Board"
              onPress={() => minimized.set(false)}
              class="flex-row items-center gap-1.5 px-1"
            >
              <Text class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}>
                Race
              </Text>
              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                {runningSummary()}
              </Text>
            </Button>
            <UiIconButton
              icon="ChevronDown"
              size={12}
              accessibilityLabel="Expand Race Board"
              tooltip="Expand"
              onPress={() => minimized.set(false)}
              class="size-6"
            />
            <UiIconButton
              icon="X"
              size={12}
              accessibilityLabel="Close Race Board"
              tooltip="Close"
              onPress={closeRaceBoard}
              class="size-6"
            />
          </View>
        }
      >
        <View
          accessibilityLabel="Race Board"
          testID="race-board"
          class="pointer-events-auto flex-col border rounded-2xl corner-squircle shadow-lg overflow-hidden"
          style={{
            ...glassStyle(),
            width: cardWidth(),
            height: cardHeight(),
          }}
        >
          <View class="h-11 shrink-0 flex-row items-center justify-between gap-2 px-3.5">
            <View class="flex-row items-center gap-2 min-w-0">
              <UiIcon name="GitCompare" size={14} tone="icon-muted" />
              <Text
                class={`text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
              >
                Race Board
              </Text>
            </View>

            <View class="flex-row items-center gap-1.5 shrink-0">
              <View class="w-[152px]">
                <UiSegmented<RaceBoardTab>
                  options={[
                    { id: "runs", label: sessions().length > 0 ? `Runs (${sessions().length})` : "Runs" },
                    { id: "setup", label: "New" },
                  ]}
                  value={activeTab()}
                  onChange={(tab) => activeTab.set(tab)}
                />
              </View>
              <UiIconButton
                icon="Minus"
                size={12}
                accessibilityLabel="Minimize Race Board"
                tooltip="Minimize to pill"
                onPress={() => minimized.set(true)}
                class="size-6"
              />
              <UiIconButton
                icon="X"
                size={12}
                accessibilityLabel="Close"
                tooltip="Close (Esc)"
                onPress={closeRaceBoard}
                class="size-6"
              />
            </View>
          </View>

          <UiDivider />

          <Scroll
            testID="race-board-scroll"
            scrollbar={SUBTLE_SCROLLBAR_THEME}
            class="flex-1 min-h-0"
            contentClass="gap-3 p-3.5"
          >
            <If when={activeTab() === "setup"}>
              <View testID="race-setup" class="gap-3">
                <View class="gap-1">
                  <Text class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}>
                    Prompt
                  </Text>
                  <UiInput
                    accessibilityLabel="What should the models change?"
                    value={promptDraft()}
                    onChange={(value) => promptDraft.set(value)}
                    onSubmit={launchRace}
                    placeholder="Describe what to compare…"
                  />
                </View>

                <View class="flex-row gap-2">
                  <View class="flex-1 min-w-0 gap-1">
                    <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                      Screen
                    </Text>
                    <UiSelect
                      items={screens().map((frame) => ({ value: frame.id, title: `${frame.title} · ${frame.width}×${frame.height}` }))}
                      value={targetScreen()?.id ?? ""}
                      accessibilityLabel="Screen to change"
                      renderItem={(item) => (
                        <Text
                          testID={`race-screen-option-${item.value}`}
                          class="text-foreground text-(--type-control-size)/(--type-control-leading) tabular-nums"
                        >
                          {item.title}
                        </Text>
                      )}
                      onChange={(event) => {
                        if (event.value) screenId.set(event.value);
                      }}
                      trigger={
                        <Button
                          testID="race-screen-select"
                          class="h-7 w-full flex-row items-center justify-between gap-2 rounded-md border border-hairline bg-field px-2 hover:bg-muted focus-visible:border-ring"
                        >
                          <Text class="flex-1 text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 tabular-nums">
                            {targetScreen() ? `${targetScreen()?.title} · ${targetScreen()?.width}×${targetScreen()?.height}` : "No screen"}
                          </Text>
                          <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
                        </Button>
                      }
                      popupClass="w-56 rounded-lg border p-1 shadow-md"
                      itemClass="rounded-md px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
                    />
                  </View>

                  <View class="flex-1 min-w-0 gap-1">
                    <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                      Reference
                    </Text>
                    <UiSelect
                      items={[
                        { value: "", title: "No reference" },
                        ...references().map((item) => ({ value: item.id, title: item.title })),
                      ]}
                      value={referenceId()}
                      accessibilityLabel="Reference (optional)"
                      renderItem={(item) => (
                        <Text
                          testID={`race-reference-option-${item.value}`}
                          class="text-foreground text-(--type-control-size)/(--type-control-leading)"
                        >
                          {item.title}
                        </Text>
                      )}
                      onChange={(event) => referenceId.set(event.value ?? "")}
                      trigger={
                        <Button
                          testID="race-reference-select"
                          class="h-7 w-full flex-row items-center justify-between gap-2 rounded-md border border-hairline bg-field px-2 hover:bg-muted focus-visible:border-ring"
                        >
                          <Text class="flex-1 text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                            {reference()?.title ?? "No reference"}
                          </Text>
                          <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
                        </Button>
                      }
                      popupClass="w-56 rounded-lg border p-1 shadow-md"
                      itemClass="rounded-md px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
                    />
                  </View>
                </View>

                <View class="gap-1">
                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                    Viewport
                  </Text>
                  <UiSelect
                    items={viewportItems()}
                    value={viewportMode()}
                    accessibilityLabel="Target viewport"
                    renderItem={(item) => (
                      <Text
                        testID={`race-viewport-option-${item.value}`}
                        class="text-foreground text-(--type-control-size)/(--type-control-leading) tabular-nums"
                      >
                        {item.title}
                      </Text>
                    )}
                    onChange={(event) => {
                      const v = event.value;
                      if (v === "auto" || v === "match" || v === "web-1440" || v === "web-1280" || v === "tablet" || v === "ios") {
                        viewportMode.set(v);
                      }
                    }}
                    trigger={
                      <Button
                        testID="race-viewport-select"
                        class="h-7 w-full flex-row items-center justify-between gap-2 rounded-md border border-hairline bg-field px-2 hover:bg-muted focus-visible:border-ring"
                      >
                        <Text class="flex-1 text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 tabular-nums">
                          {viewportTriggerLabel()}
                        </Text>
                        <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
                      </Button>
                    }
                    popupClass="w-64 rounded-lg border p-1 shadow-md"
                    itemClass="rounded-md px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
                  />
                </View>

                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}>
                      Contenders
                    </Text>
                    <UiButton
                      label="Add model"
                      accessibilityLabel="Add slot"
                      icon="Plus"
                      size="sm"
                      variant="ghost"
                      onPress={addSlot}
                    />
                  </View>

                  <View class="gap-1.5">
                    <Each of={slots()} key={(s) => s.id}>
                      {(slot, idx) => {
                        const harnessItems = (): SelectItem[] =>
                          pickerHarnesses().map((h) => ({
                            value: h.id,
                            title: h.label,
                          }));
                        const modelList = () => modelsForHarness(slot().harness);
                        const modelItems = (): SelectItem[] =>
                          modelList().map((m) => ({
                            value: m.id,
                            title: m.label,
                          }));
                        const activeModelValue = () =>
                          slot().model ?? modelList()[0]?.id ?? "";
                        const activeModelTitle = () =>
                          formatCompactModelName(
                            modelList().find((m) => m.id === activeModelValue())?.label ?? "Default",
                            { harnessLabel: agentHarnessLabel(slot().harness) },
                          );
                        const effortList = () => effortsForHarness(slot().harness);
                        const effortItems = (): SelectItem[] =>
                          effortList().map((ef) => ({
                            value: ef.id,
                            title: ef.label,
                          }));
                        const activeEffortTitle = () =>
                          effortList().find((ef) => ef.id === slot().effort)?.label ??
                          "Default";

                        return (
                          <View
                            testID={`race-slot-${idx()}`}
                            class="min-w-0 flex-row items-center gap-1"
                          >
                            <UiSelect
                              items={harnessItems()}
                              value={slot().harness}
                              accessibilityLabel={`Slot ${idx() + 1} agent`}
                              onOpenChange={(ev) => {
                                if (ev.open) discoverHarnessModels(props.slug, slot().harness);
                              }}
                              onChange={(ev) => {
                                if (!ev.value) return;
                                const nextH = ev.value;
                                discoverHarnessModels(props.slug, nextH);
                                updateSlot(slot().id, {
                                  harness: nextH,
                                  model: null,
                                  effort: "default",
                                });
                              }}
                              popupClass="w-40 gap-0.5 border p-1 shadow-md"
                              itemClass="rounded-md px-2 py-1 text-foreground focus:bg-muted selected:bg-selection-row"
                              renderItem={(item) => (
                                <View
                                  testID={"race-harness-option-" + item.value}
                                  class="flex-row items-center gap-2"
                                >
                                  <HarnessIcon harness={harnessIconId(item.value)} size={13} />
                                  <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                                    {item.title}
                                  </Text>
                                </View>
                              )}
                              trigger={
                                <Button
                                  testID={"race-slot-harness-" + idx()}
                                  class="h-7 w-[134px] flex-row items-center gap-1.5 rounded-md bg-field pl-2 pr-2 border border-hairline hover:bg-muted focus-visible:border-ring"
                                >
                                  <HarnessIcon harness={harnessIconId(slot().harness)} size={13} />
                                  <Text class="flex-1 min-w-0 text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                                    {agentHarnessLabel(slot().harness)}
                                  </Text>
                                  <UiIcon name="ChevronDown" size={10} tone="icon-muted" />
                                </Button>
                              }
                            />
                            <View class="flex-1 min-w-0">
                              <UiSelect
                                items={modelItems()}
                                value={activeModelValue()}
                                accessibilityLabel={`Slot ${idx() + 1} model`}
                                onOpenChange={(ev) => {
                                  if (ev.open) {
                                    discoverHarnessModels(props.slug, slot().harness);
                                  }
                                }}
                                onChange={(ev) => {
                                  if (ev.value) {
                                    updateSlot(slot().id, { model: ev.value });
                                  }
                                }}
                                popupClass="w-56 gap-0.5 border p-1 shadow-md"
                                itemClass="rounded-md px-2 py-1 text-foreground focus:bg-muted selected:bg-selection-row"
                                trigger={
                                  <Button class="h-7 w-full flex-row items-center justify-between gap-1 rounded-md bg-field px-2 border border-hairline hover:bg-muted focus-visible:border-ring">
                                    <Text class="flex-1 text-left text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                                      {activeModelTitle()}
                                    </Text>
                                    <UiIcon name="ChevronDown" size={10} tone="icon-muted" />
                                  </Button>
                                }
                              />
                            </View>
                            <UiSelect
                              items={effortItems()}
                              value={slot().effort}
                              accessibilityLabel={`Slot ${idx() + 1} reasoning effort`}
                              onChange={(ev) => {
                                if (ev.value) {
                                  updateSlot(slot().id, {
                                    effort:
                                      REASONING_EFFORTS.find((effort) => effort.id === ev.value)
                                        ?.id ?? "default",
                                  });
                                }
                              }}
                              popupClass="w-28 gap-0.5 border p-1 shadow-md"
                              itemClass="rounded-md px-2 py-1 text-foreground focus:bg-muted selected:bg-selection-row"
                              trigger={
                                <Button class="h-7 w-[78px] flex-row items-center justify-between gap-1 rounded-md bg-field px-2 border border-hairline hover:bg-muted focus-visible:border-ring">
                                  <Text class="flex-1 min-w-0 text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                                    {activeEffortTitle()}
                                  </Text>
                                  <UiIcon name="ChevronDown" size={10} tone="icon-muted" />
                                </Button>
                              }
                            />
                            <If when={slots().length > 2}>
                              <UiIconButton
                                icon="X"
                                size={11}
                                accessibilityLabel={`Remove slot ${idx() + 1}`}
                                onPress={() => removeSlot(slot().id)}
                                class="size-6"
                              />
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>

                <View class="flex-row items-center justify-between gap-2 rounded-lg border border-hairline bg-field/60 px-2.5 py-2">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}>
                      Blind arena
                    </Text>
                    <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                      Hide model names until you reveal or promote a winner.
                    </Text>
                  </View>
                  <Switch
                    testID="race-blind-toggle"
                    accessibilityLabel="Blind arena mode"
                    checked={blindModeDraft()}
                    onChange={(event) => blindModeDraft.set(event.checked)}
                    trackClass="h-[18px] w-9 rounded-full bg-slider-track p-0.5 transition-colors checked:bg-accent"
                    thumbClass="h-3.5 w-5 rounded-full bg-switch-thumb shadow-xs transition-transform checked:translate-x-3"
                  />
                </View>

                <View class="flex-row items-center justify-end gap-2 pt-1">
                  <UiButton
                    label="Prepare race"
                    size="sm"
                    variant="secondary"
                    disabled={!promptDraft().trim() || !targetScreen() || slots().length < 2}
                    onPress={launchRace}
                  />
                  <UiButton
                    label="Start race"
                    icon="Play"
                    size="sm"
                    variant="primary"
                    disabled={!promptDraft().trim() || !targetScreen() || slots().length < 2}
                    onPress={launchAndRunRace}
                  />
                </View>
              </View>
            </If>

            <If when={activeTab() === "runs"}>
              <View class="gap-3">
                <If
                  when={sessions().length > 0}
                  else={
                    <View class="items-center justify-center gap-2 py-6 px-4 rounded-xl border border-hairline bg-card/60">
                      <UiIcon name="GitCompare" size={18} tone="icon-muted" />
                      <Text class="text-muted-foreground text-center text-(--type-control-size)/(--type-control-leading)">
                        Compare multiple models side by side on the same screen.
                      </Text>
                      <UiButton
                        label="Start a race"
                        icon="Plus"
                        size="sm"
                        variant="primary"
                        onPress={() => activeTab.set("setup")}
                      />
                    </View>
                  }
                >
                  <Each of={sessions()} key={(s) => s.raceId}>
                    {(session, sessionIndex) => {
                      const detailsOpen = signal(false);
                      const roundNumber = () => sessions().length - sessionIndex();
                      const isLatest = () => sessionIndex() === 0 && sessions().length > 1;
                      const prompt = () => shortRacePrompt(session().prompt);
                      const blinded = () => isRaceBlinded(session());
                      const doneCount = () =>
                        session().candidates.filter(
                          (c) => c.status === "completed" || c.status === "promoted",
                        ).length;
                      const totalCount = () => session().candidates.length;
                      const anyRunning = () =>
                        session().status === "running" || session().candidates.some((c) => c.status === "running");
                      const allDone = () => totalCount() > 0 && doneCount() === totalCount();
                      const baseFrame = () =>
                        (session().targetFrameId ? screens().find((f) => f.id === session().targetFrameId) : undefined) ??
                        (session().targetFile ? screens().find((f) => f.file === session().targetFile) : undefined) ??
                        screens()[0] ??
                        null;
                      const thumbW = () => baseFrame()?.width ?? 393;
                      const thumbH = () => baseFrame()?.height ?? 852;
                      const progressPct = () =>
                        totalCount() > 0 ? Math.max(8, Math.round((doneCount() / totalCount()) * 100)) : 0;

                      return (
                        <View
                          testID={`race-session-${session().raceId}`}
                          class="overflow-hidden rounded-2xl corner-squircle border border-hairline bg-card"
                        >
                          <View class="gap-1.5 border-b border-hairline px-3.5 py-2.5">
                            <View class="flex-row items-center justify-between gap-2">
                              <View class="flex-row items-center gap-1.5 min-w-0">
                                <View class="shrink-0 flex-row items-center gap-1.5 rounded-full bg-field px-2 py-0.5 border border-hairline">
                                  <View
                                    class="size-1.5 rounded-full"
                                    classList={{
                                      "bg-live": allDone() || session().status === "promoted",
                                      "bg-accent": anyRunning() && !allDone(),
                                      "bg-muted-foreground":
                                        !allDone() && !anyRunning() && session().status !== "promoted",
                                    }}
                                  />
                                  <Text class={`text-foreground text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
                                    {`Race ${roundNumber()}`}
                                  </Text>
                                </View>
                                <If when={isLatest()}>
                                  <View class="shrink-0 rounded-full bg-accent/12 px-1.5 py-0.5">
                                    <Text class={`text-accent text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
                                      Latest
                                    </Text>
                                  </View>
                                </If>
                                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                  {formatRaceSessionMeta(session().status, anyRunning(), doneCount(), totalCount())}
                                </Text>
                              </View>
                              <View class="flex-row items-center gap-0.5 shrink-0">
                                <If
                                  when={blinded()}
                                  else={
                                    <UiIconButton
                                      icon="EyeOff"
                                      size={12}
                                      accessibilityLabel="Enable blind arena"
                                      tooltip="Hide model names (Blind arena)"
                                      onPress={() => setRaceBlindModeForProject(props.slug, session().raceId, true, false)}
                                      class="size-6"
                                    />
                                  }
                                >
                                  <Button
                                    accessibilityLabel="Reveal blind models"
                                    onPress={() => setRaceBlindModeForProject(props.slug, session().raceId, true, true)}
                                    class="h-6 flex-row items-center gap-1 rounded-md border border-hairline bg-field px-2 hover:bg-selection-row active:scale-[0.97]"
                                  >
                                    <UiIcon name="Eye" size={11} tone="icon" />
                                    <Text class={`text-foreground text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
                                      Reveal
                                    </Text>
                                  </Button>
                                </If>
                                <If when={!anyRunning()}>
                                  <UiIconButton
                                    icon="Download"
                                    size={12}
                                    accessibilityLabel="Export race card"
                                    tooltip="Export shareable Race Card PNG"
                                    onPress={() => exportRaceCardForProject(props.slug, session().raceId, colorScheme())}
                                    class="size-6"
                                  />
                                </If>
                                <If when={Boolean(props.onFocusRace) && session().candidates.length > 0}>
                                  <UiIconButton
                                    icon="Eye"
                                    size={12}
                                    accessibilityLabel="Focus race on canvas"
                                    tooltip="Focus on canvas"
                                    onPress={() => props.onFocusRace?.(session().raceId)}
                                    class="size-6"
                                  />
                                </If>
                                <UiIconButton
                                  icon="Archive"
                                  size={12}
                                  accessibilityLabel="Archive race"
                                  tooltip="Hide from canvas (Archive)"
                                  onPress={() => archiveRaceForProject(props.slug, session().raceId)}
                                  class="size-6"
                                />
                                <UiIconButton
                                  icon={detailsOpen() ? "ChevronDown" : "ChevronRight"}
                                  size={12}
                                  accessibilityLabel="Race details"
                                  tooltip={detailsOpen() ? "Hide race details" : "Show race details"}
                                  active={detailsOpen()}
                                  onPress={() => detailsOpen.update((open) => !open)}
                                  class="size-6"
                                />
                              </View>
                            </View>
                            <Text
                              class="text-foreground/90 text-(--type-control-size)/(--type-control-leading) line-clamp-1"
                            >
                              {prompt()}
                            </Text>
                            <If when={anyRunning()}>
                              <View class="h-1 w-full overflow-hidden rounded-full bg-field">
                                <View
                                  class="h-full rounded-full bg-accent"
                                  style={{ width: `${progressPct()}%` }}
                                />
                              </View>
                            </If>
                          </View>

                          <View class="p-2 gap-1">
                            <Each
                              of={session().candidates}
                              key={(candidate) => candidate.candidateId}
                            >
                              {(candidate, candIdx) => {
                                const isActive = () =>
                                  session().winnerCandidateId === candidate().candidateId;
                                const failed = () => candidate().status === "failed";
                                const running = () => candidate().status === "running";
                                const completed = () => candidate().status === "completed";
                                const display = () =>
                                  formatCandidateDisplay(
                                    session(),
                                    candidate(),
                                    candIdx(),
                                    modelsForHarness(candidate().harness),
                                  );
                                const elapsed = () => formatElapsedMs(candidate().elapsedMs);
                                const audit = () => formatCandidateAudit(candidate().auditErrors, candidate().auditWarnings);
                                const liveActivity = () => candidate().activity?.trim() || null;
                                const previewThumb = () =>
                                  raceThumbnailUrl(
                                    props.slug,
                                    session().raceId,
                                    candidate().candidateId,
                                    colorScheme(),
                                    thumbW(),
                                    thumbH(),
                                    "lo",
                                    candidate().revision ?? 0,
                                  );

                                return (
                                  <View
                                    testID={`race-candidate-${candidate().candidateId}`}
                                    class="min-h-11 flex-row items-center gap-2.5 rounded-xl px-2.5 py-1.5 border"
                                    classList={{
                                      "bg-selection-row border-accent/25": isActive(),
                                      "bg-field/45 border-transparent": !isActive(),
                                    }}
                                  >
                                    <If
                                      when={previewThumb()}
                                      else={
                                        <If
                                          when={display().blinded}
                                          else={
                                            <View class="size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-card">
                                              <HarnessIcon
                                                harness={harnessIconId(candidate().harness)}
                                                size={13}
                                              />
                                            </View>
                                          }
                                        >
                                          <View class="size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-selection-row">
                                            <Text class={`text-foreground text-(--type-control-size)/(--type-control-leading) tabular-nums font-[${token("weight-emphasis")}]`}>
                                              {display().letter}
                                            </Text>
                                          </View>
                                        </If>
                                      }
                                    >
                                      {(thumb) => (
                                        <View class="w-7 h-9 shrink-0 overflow-hidden rounded-md border border-hairline bg-card">
                                          <Image
                                            src={thumb()}
                                            class="w-7 h-9 object-cover object-top"
                                          />
                                        </View>
                                      )}
                                    </If>
                                    <View class="flex-1 min-w-0 gap-0.5">
                                      <View class="flex-row items-center gap-1.5 min-w-0">
                                        <If when={Boolean(previewThumb()) && !display().blinded}>
                                          <HarnessIcon
                                            harness={harnessIconId(candidate().harness)}
                                            size={11}
                                          />
                                        </If>
                                        <Text
                                          class={`min-w-0 shrink text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
                                        >
                                          {display().primary}
                                        </Text>
                                        <If when={!display().blinded && Boolean(display().effort)}>
                                          <Text class="shrink-0 text-muted-foreground/65 text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                            {display().effort ?? ""}
                                          </Text>
                                        </If>
                                        <If when={Boolean(elapsed())}>
                                          <Text class="shrink-0 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
                                            {elapsed() ?? ""}
                                          </Text>
                                        </If>
                                      </View>
                                      <If
                                        when={running() && Boolean(liveActivity())}
                                        else={
                                          <View class="flex-row items-center gap-1.5 min-w-0">
                                            <If when={Boolean(display().secondary)}>
                                              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                                {display().secondary ?? ""}
                                              </Text>
                                            </If>
                                            <If when={completed() || isActive()}>
                                              <Text
                                                class="shrink-0 text-(--type-caption-size)/(--type-caption-leading) tabular-nums"
                                                classList={{
                                                  "text-live": audit().tone === "live",
                                                  "text-destructive": audit().tone === "destructive",
                                                  "text-muted-foreground": audit().tone === "muted",
                                                }}
                                              >
                                                {audit().text}
                                              </Text>
                                            </If>
                                          </View>
                                        }
                                      >
                                        <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums">
                                          {(candidate().toolCalls ?? 0) > 0
                                            ? `${liveActivity()} · ${candidate().toolCalls} ${candidate().toolCalls === 1 ? "step" : "steps"}`
                                            : (liveActivity() ?? "")}
                                        </Text>
                                      </If>
                                    </View>
                                    <If when={isActive() || running() || failed() || !completed()}>
                                      <View
                                        class="shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5"
                                        classList={{
                                          "bg-live/12": isActive(),
                                          "bg-destructive/12": failed(),
                                          "bg-field": !isActive() && !failed(),
                                        }}
                                      >
                                        <If when={running()}>
                                          <FrameWorkingIndicator active width={14} />
                                        </If>
                                        <Text
                                          class="text-(--type-caption-size)/(--type-caption-leading)"
                                          accessibilityLiveRegion="polite"
                                          classList={{
                                            "text-live": isActive(),
                                            "text-destructive": failed(),
                                            "text-muted-foreground": !isActive() && !failed(),
                                          }}
                                        >
                                          {formatRaceCandidateStatus(isActive(), failed(), running())}
                                        </Text>
                                      </View>
                                    </If>
                                    <RaceCandidateActions
                                      slug={props.slug}
                                      race={session()}
                                      candidate={candidate()}
                                      index={candIdx()}
                                    />
                                  </View>
                                );
                              }}
                            </Each>
                          </View>

                          <If when={detailsOpen()}>
                            <View class="gap-2 border-t border-hairline px-3 py-2.5">
                              <Each
                                of={session().candidates}
                                key={(candidate) => candidate.candidateId}
                              >
                                {(candidate, detIdx) => {
                                  const auditExpanded = signal(false);
                                  const display = () =>
                                    formatCandidateDisplay(
                                      session(),
                                      candidate(),
                                      detIdx(),
                                      modelsForHarness(candidate().harness),
                                    );
                                  const errors = () => candidate().auditErrors;
                                  const warnings = () => candidate().auditWarnings;
                                  const diagnostics = () => candidate().auditDiagnostics ?? [];
                                  const passedAll = () => errors() === 0 && warnings() === 0;
                                  const auditText = () =>
                                    passedAll()
                                      ? "Checks passed"
                                      : `${errors()} ${errors() === 1 ? "error" : "errors"} · ${warnings()} ${warnings() === 1 ? "warning" : "warnings"}`;
                                  const canInspectAudit = () => diagnostics().length > 0;
                                  const summary = () =>
                                    candidate()
                                      .summary.replace(/\s*·\s*\d+E\s*\/\s*\d+W\s*$/i, "")
                                      .trim();

                                  return (
                                    <View class="gap-1.5 rounded-lg bg-field px-2.5 py-2">
                                      <View class="flex-row items-center justify-between gap-2">
                                        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                                          <If when={!display().blinded}>
                                            <HarnessIcon
                                              harness={harnessIconId(candidate().harness)}
                                              size={12}
                                            />
                                          </If>
                                          <Text
                                            class={`min-w-0 shrink text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
                                          >
                                            {display().primary}
                                          </Text>
                                          <If when={!display().blinded && Boolean(display().effort)}>
                                            <Text class="shrink-0 text-muted-foreground/65 text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                              {display().effort ?? ""}
                                            </Text>
                                          </If>
                                          <View class="flex-1" />
                                        </View>
                                        <If
                                          when={canInspectAudit()}
                                          else={
                                            <Text
                                              class="shrink-0 text-(--type-caption-size)/(--type-caption-leading) tabular-nums"
                                              classList={{
                                                "text-live": passedAll(),
                                                "text-muted-foreground": !passedAll(),
                                              }}
                                            >
                                              {auditText()}
                                            </Text>
                                          }
                                        >
                                          <Button
                                            accessibilityLabel={`Inspect audit checks for ${candidate().label}`}
                                            selected={auditExpanded()}
                                            onPress={() => auditExpanded.update((v) => !v)}
                                            class="shrink-0 flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-muted/70"
                                          >
                                            <Text
                                              class="text-(--type-caption-size)/(--type-caption-leading) tabular-nums"
                                              classList={{
                                                "text-destructive": errors() > 0,
                                                "text-muted-foreground": errors() === 0,
                                              }}
                                            >
                                              {auditText()}
                                            </Text>
                                            <UiIcon
                                              name={auditExpanded() ? "ChevronDown" : "ChevronRight"}
                                              size={10}
                                              tone="icon-muted"
                                            />
                                          </Button>
                                        </If>
                                      </View>
                                      <If when={auditExpanded() && diagnostics().length > 0}>
                                        <View class="gap-1 border-t border-hairline/70 pt-1.5">
                                          <Each
                                            of={diagnostics()}
                                            key={(d, i) => `${d.code}:${d.target}:${i}`}
                                          >
                                            {(diag) => (
                                              <View class="gap-0.5 rounded-md bg-card/80 border border-hairline/70 px-2 py-1">
                                                <View class="flex-row items-center justify-between gap-2">
                                                  <Text
                                                    class="font-mono text-[10.5px]/[14px] line-clamp-1"
                                                    classList={{
                                                      "text-destructive": diag().severity === "error",
                                                      "text-foreground/85": diag().severity !== "error",
                                                    }}
                                                  >
                                                    {diag().code}
                                                  </Text>
                                                  <Text class="text-muted-foreground/80 font-mono text-[10px]/[14px] line-clamp-1">
                                                    {diag().target}
                                                  </Text>
                                                </View>
                                                <Text class="text-muted-foreground text-[11px]/[15px]">
                                                  {diag().message}
                                                </Text>
                                              </View>
                                            )}
                                          </Each>
                                        </View>
                                      </If>
                                      <If when={summary()}>
                                        <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-3">
                                          {summary()}
                                        </Text>
                                      </If>
                                    </View>
                                  );
                                }}
                              </Each>
                            </View>
                          </If>

                          <If when={session().status === "active"}>
                            <View class="flex-row items-center justify-between gap-2 border-t border-hairline px-3 py-2">
                              <UiButton
                                label="Discard race"
                                accessibilityLabel="Discard race"
                                size="sm"
                                variant="ghost"
                                onPress={() =>
                                  discardRaceForProject(props.slug, session().raceId)
                                }
                              />
                              <UiButton
                                label="Run models"
                                size="sm"
                                variant="primary"
                                onPress={() =>
                                  runRaceCandidatesForProject(props.slug, session().raceId)
                                }
                              />
                            </View>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>

                <If when={archivedSessions().length > 0}>
                  <View class="gap-2">
                    <Button
                      accessibilityLabel={
                        archivedOpen() ? "Hide archived races" : "Show archived races"
                      }
                      onPress={() => archivedOpen.update((open) => !open)}
                      class="h-7 flex-row items-center gap-1.5 rounded-md px-1 hover:bg-field"
                    >
                      <UiIcon
                        name={archivedOpen() ? "ChevronDown" : "ChevronRight"}
                        size={12}
                        tone="icon-muted"
                      />
                      <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                        {`Archived (${archivedSessions().length})`}
                      </Text>
                    </Button>
                    <If when={archivedOpen()}>
                      <View class="gap-1.5">
                        <Each of={archivedSessions()} key={(s) => s.raceId}>
                          {(session) => (
                            <View
                              testID={`race-archived-${session().raceId}`}
                              class="flex-row items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2"
                            >
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                                  {session().prompt.split("\n\n")[0]}
                                </Text>
                                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                  {`${session().candidates.length} models`}
                                </Text>
                              </View>
                              <If when={Boolean(props.onFocusRace)}>
                                <UiIconButton
                                  icon="Eye"
                                  size={12.5}
                                  accessibilityLabel="Show race on canvas"
                                  tooltip="Show on canvas"
                                  onPress={() => {
                                    restoreRaceForProject(props.slug, session().raceId);
                                    props.onFocusRace?.(session().raceId);
                                  }}
                                />
                              </If>
                              <UiIconButton
                                icon="Undo2"
                                size={12.5}
                                accessibilityLabel="Restore race"
                                tooltip="Restore to canvas"
                                onPress={() => restoreRaceForProject(props.slug, session().raceId)}
                              />
                              <UiIconButton
                                icon="Trash2"
                                size={12.5}
                                accessibilityLabel="Delete race permanently"
                                tooltip="Delete permanently"
                                onPress={() => discardRaceForProject(props.slug, session().raceId)}
                              />
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </If>
          </Scroll>
        </View>
      </If>
    </View>
  );
}
