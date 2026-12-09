import { computed, Scroll, signal, Text, token, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  activeFrameId, exportFramesToHtml, pickExportSavePath, projectBySlug,
  selectedFrameIds, setUiInputFocused,
} from "../store";
import type { DesignFrame } from "../types";
import { basenamePath, dirnamePath, UiButton, UiIcon, UiIconButton, type IconName } from "../ui";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAPTION = "text-(--type-caption-size)/(--type-caption-leading)";

function defaultExportDestination(slug: string, frameIds: readonly string[]): string {
  const suffix = frameIds.length === 1 ? `-${frameIds[0]}` : "-prototype";
  return `~/Downloads/${slug}${suffix}.html`;
}

function visibleProjectFrames(slug: string): DesignFrame[] {
  return projectBySlug(slug)?.project.frames.filter((f) => !f.hidden) ?? [];
}

function resolveCanvasSelection(frames: readonly DesignFrame[]): string[] {
  const selected = new Set(selectedFrameIds());
  if (selected.size > 0) {
    const matched = frames.filter((f) => selected.has(f.id)).map((f) => f.id);
    if (matched.length > 0) return matched;
  }
  const active = activeFrameId();
  if (active && frames.some((f) => f.id === active)) return [active];
  return [];
}

function deviceIconName(device: DesignFrame["device"]): IconName {
  if (device === "ios") return "Smartphone";
  if (device === "desktop") return "Monitor";
  return "Globe";
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

export function createWorkspaceExportDialog(getSlug: () => string) {
  const open = signal(false);
  const checkedIds = signal<string[]>([]);
  const destination = signal("");
  const customDestination = signal(false);

  const setCheckedIds = (ids: string[]) => {
    checkedIds.set(ids);
    if (!customDestination()) {
      destination.set(defaultExportDestination(getSlug(), ids));
    }
  };

  const show = () => {
    const slug = getSlug();
    const frames = visibleProjectFrames(slug);
    const canvasSel = resolveCanvasSelection(frames);
    const initialIds = canvasSel.length > 0 ? canvasSel : frames.map((f) => f.id);
    customDestination.set(false);
    checkedIds.set(initialIds);
    destination.set(defaultExportDestination(slug, initialIds));
    open.set(true);
  };

  const setDestination = (next: string) => {
    customDestination.set(true);
    destination.set(next);
  };

  const close = () => {
    setUiInputFocused(false);
    open.set(false);
  };

  return { open, checkedIds, setCheckedIds, destination, setDestination, show, close };
}

function ScopePillButton(props: {
  testID: string;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      class="h-6 shrink-0 items-center justify-center rounded-md corner-squircle px-2 active:scale-[0.97]"
      classList={{
        "bg-selection-row": props.active,
        "bg-transparent hover:bg-field": !props.active,
      }}
    >
      <Text
        class={`${CAPTION} tabular-nums font-[${token(props.active ? "weight-emphasis" : "weight-regular")}]`}
        classList={{
          "text-foreground": props.active,
          "text-muted-foreground": !props.active,
        }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

export function WorkspaceExportDialog(props: {
  slug: string;
  dialog: ReturnType<typeof createWorkspaceExportDialog>;
}) {
  const frames = computed(() => visibleProjectFrames(props.slug));
  const canvasSelection = computed(() => resolveCanvasSelection(frames()));
  const orderedCheckedIds = computed(() => {
    const picked = new Set(props.dialog.checkedIds());
    return frames()
      .filter((f) => picked.has(f.id))
      .map((f) => f.id);
  });
  const startFrameId = computed(() => {
    const ids = orderedCheckedIds();
    const active = activeFrameId();
    if (active && ids.includes(active)) return active;
    return ids[0] ?? null;
  });
  const allIds = computed(() => frames().map((f) => f.id));
  const matchesCanvasSelection = () =>
    canvasSelection().length > 0 && sameIdSet(orderedCheckedIds(), canvasSelection());
  const matchesAll = () =>
    allIds().length > 0 && orderedCheckedIds().length === allIds().length;

  const canSubmit = () =>
    orderedCheckedIds().length > 0 && props.dialog.destination().trim().length > 0;

  const footerHint = () => {
    const count = orderedCheckedIds().length;
    if (count === 0) return "Select at least one frame to export";
    if (count === 1) return "Single standalone HTML file";
    return `Interactive ${count}-screen HTML prototype`;
  };

  const toggleFrame = (frameId: string) => {
    const current = new Set(orderedCheckedIds());
    if (current.has(frameId)) current.delete(frameId);
    else current.add(frameId);
    const ordered = frames()
      .filter((f) => current.has(f.id))
      .map((f) => f.id);
    props.dialog.setCheckedIds(ordered);
  };

  const submit = () => {
    const ids = orderedCheckedIds();
    const start = startFrameId();
    if (!start || ids.length === 0) return;
    const trimmed = props.dialog.destination().trim();
    if (!trimmed) return;
    exportFramesToHtml(props.slug, ids, start, trimmed);
    props.dialog.close();
  };

  const chooseFolder = () => {
    const cur = props.dialog.destination().trim();
    const trailingSep = /[\\/]$/.test(cur);
    const defaultName = trailingSep ? `${props.slug}.html` : (basenamePath(cur) || `${props.slug}.html`);
    const defaultDir = trailingSep ? cur : (dirnamePath(cur) || undefined);
    const picked = pickExportSavePath(defaultName, defaultDir);
    if (picked) props.dialog.setDestination(picked);
  };

  return (
    <View testID="export-html-dialog" class="absolute inset-0 items-center justify-center bg-background/60 p-6">
      <View class="w-[448px] max-w-full overflow-hidden rounded-2xl corner-squircle border border-floating-border bg-popover shadow-lg">
        <View class="flex-row items-start justify-between gap-3 border-b border-hairline px-4 py-3.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class={`text-foreground text-(--type-heading-size)/(--type-heading-leading) font-[${token("weight-emphasis")}]`}>
              Export HTML
            </Text>
            <Text class={`text-muted-foreground ${CAPTION}`}>
              Self-contained offline HTML with inlined CSS and assets.
            </Text>
          </View>
          <UiIconButton
            icon="X"
            size={13}
            accessibilityLabel="Close export dialog"
            onPress={() => props.dialog.close()}
            class="size-6"
          />
        </View>

        <View class="gap-4 p-4">
          <View class="gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Frames</Text>
                <View class="rounded-md bg-field px-1.5 py-0.5">
                  <Text class={`text-muted-foreground ${CAPTION} tabular-nums`}>
                    {`${orderedCheckedIds().length} of ${frames().length}`}
                  </Text>
                </View>
              </View>
              <View class="flex-row items-center gap-1">
                <If when={canvasSelection().length > 0 && canvasSelection().length < frames().length}>
                  <ScopePillButton
                    testID="export-scope-selected"
                    label={`Selected (${canvasSelection().length})`}
                    active={matchesCanvasSelection()}
                    onPress={() => props.dialog.setCheckedIds(canvasSelection())}
                  />
                </If>
                <ScopePillButton
                  testID="export-scope-all"
                  label={`All (${frames().length})`}
                  active={matchesAll()}
                  onPress={() => props.dialog.setCheckedIds(allIds())}
                />
              </View>
            </View>

            <View
              testID="export-frame-list"
              class="overflow-hidden rounded-xl corner-squircle border border-hairline bg-card"
            >
              <If
                when={frames().length > 0}
                else={
                  <View class="items-center justify-center px-3 py-5">
                    <Text class={`text-muted-foreground ${CTRL}`}>No visible frames to export.</Text>
                  </View>
                }
              >
                <Scroll class="max-h-[212px] w-full" contentClass="py-1">
                  <Each of={frames()} key={(frame) => frame.id}>
                    {(frame) => {
                      const isChecked = () => orderedCheckedIds().includes(frame().id);
                      const isStart = () =>
                        orderedCheckedIds().length > 1 && startFrameId() === frame().id;
                      return (
                        <Button
                          testID={`export-frame-${frame().id}`}
                          accessibilityLabel={`Toggle ${frame().title}`}
                          onPress={() => toggleFrame(frame().id)}
                          class="min-h-8 w-full flex-row items-center gap-2.5 px-3 py-1.5 hover:bg-field active:opacity-85"
                        >
                          <View
                            class="size-4 shrink-0 items-center justify-center rounded-[5px]"
                            classList={{
                              "bg-accent": isChecked(),
                              "border border-input bg-background": !isChecked(),
                            }}
                          >
                            <If when={isChecked()}>
                              <UiIcon name="Check" size={10} tone="accent-foreground" strokeWidth={2.2} />
                            </If>
                          </View>
                          <UiIcon
                            name={deviceIconName(frame().device)}
                            size={13}
                            tone={isChecked() ? "icon" : "icon-muted"}
                          />
                          <Text
                            class={`min-w-0 flex-1 ${CTRL} line-clamp-1`}
                            classList={{
                              "text-foreground": isChecked(),
                              "text-muted-foreground": !isChecked(),
                            }}
                          >
                            {frame().title}
                          </Text>
                          <If when={isStart()}>
                            <View class="shrink-0 rounded bg-accent/12 px-1.5 py-0.5">
                              <Text class={`text-accent text-[10px]/[12px] font-[${token("weight-emphasis")}]`}>
                                Start
                              </Text>
                            </View>
                          </If>
                          <Text class={`shrink-0 text-muted-foreground ${CAPTION} tabular-nums`}>
                            {`${frame().width}×${frame().height}`}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </Scroll>
              </If>
            </View>
          </View>

          <View class="gap-1.5">
            <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Save to</Text>
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <Input
                  testID="export-html-path-input"
                  accessibilityLabel="Export destination path"
                  value={props.dialog.destination()}
                  onFocus={() => setUiInputFocused(true)}
                  onBlur={() => setUiInputFocused(false)}
                  onChange={({ value }) => props.dialog.setDestination(value)}
                  onSubmit={submit}
                  class={`h-8 w-full rounded-lg corner-squircle border border-hairline bg-field px-2.5 text-foreground focus:border-ring ${CTRL}`}
                />
              </View>
              <UiButton
                label="Choose…"
                size="md"
                variant="secondary"
                class="h-8 rounded-lg px-3"
                accessibilityLabel="Choose export folder"
                onPress={chooseFolder}
              />
            </View>
          </View>
        </View>

        <View class="flex-row items-center justify-between gap-2 border-t border-hairline bg-sidebar px-4 py-3">
          <Text class={`min-w-0 flex-1 text-muted-foreground ${CAPTION} line-clamp-1 tabular-nums`}>
            {footerHint()}
          </Text>
          <View class="shrink-0 flex-row items-center gap-2">
            <UiButton label="Cancel" size="sm" variant="ghost" onPress={props.dialog.close} />
            <UiButton
              testID="confirm-export-html"
              label="Export HTML"
              size="sm"
              variant="primary"
              disabled={!canSubmit()}
              onPress={submit}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
