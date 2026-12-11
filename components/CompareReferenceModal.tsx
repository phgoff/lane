import { cleanup, colorScheme, computed, effect, Image, keymap, signal, Text, View, WebView } from "nsh";
import { Button } from "nsh/base";
import {
  activeCompareRefId,
  activeFrameId,
  closeCompareModal,
  framePreviewUrl,
  projectBySlug,
  referenceAssetUrl,
  referencesForProject,
  setActiveCompareRefId,
} from "../store";
import { UiButton, UiDivider, UiIcon, UiSelect, SQUIRCLE } from "../ui";

interface CompareChoice {
  id: string;
  label: string;
  kind: "reference" | "frame";
  subtitle: string;
  imageUrl: string | null;
  frameFile: string | null;
}

const MAX_COMPARE_FRAME_CHOICES = 48;

export function CompareReferenceModal(props: { slug: string }) {
  const failedImgUrl = signal<string | null>(null);
  const choiceMenuOpen = signal(false);
  effect(() => {
    try {
      const unbind = keymap.bind({
        escape: () => {
          if (choiceMenuOpen()) choiceMenuOpen.set(false);
          else closeCompareModal();
        },
      });
      cleanup(() => unbind());
    } catch {
      // Ignore in headless environments without keymap host.
    }
  });

  const entry = () => projectBySlug(props.slug);
  const frames = computed(() => (entry()?.project.frames ?? []).filter((f) => !f.hidden));
  const activeFrame = computed(() => {
    const list = frames(), cur = activeFrameId();
    return (cur ? list.find((f) => f.id === cur) : undefined) ?? list[0] ?? null;
  });

  const choices = computed<CompareChoice[]>(() => {
    const list: CompareChoice[] = [];
    for (const refItem of referencesForProject(props.slug)) {
      list.push({
        id: refItem.id,
        label: refItem.title,
        kind: "reference",
        subtitle: refItem.app ? `${refItem.app} · ${refItem.src}` : refItem.src,
        imageUrl: referenceAssetUrl(props.slug, refItem.src),
        frameFile: null,
      });
    }
    const allFrames = frames();
    const cur = activeFrame();
    const curId = cur?.id;
    const isWindowed = allFrames.length > MAX_COMPARE_FRAME_CHOICES;
    const curIdx = cur ? Math.max(0, allFrames.indexOf(cur)) : 0;
    const half = Math.floor(MAX_COMPARE_FRAME_CHOICES / 2);
    const start = isWindowed
      ? Math.max(0, Math.min(allFrames.length - MAX_COMPARE_FRAME_CHOICES, curIdx - half))
      : 0;
    const windowFrames = isWindowed ? allFrames.slice(start, start + MAX_COMPARE_FRAME_CHOICES) : allFrames;
    const seen = new Set<string>();
    const appendFrameChoice = (f: (typeof allFrames)[number]) => {
      if (f.id === curId || seen.has(f.id)) return;
      seen.add(f.id);
      list.push({
        id: `frame:${f.id}`,
        label: f.title,
        kind: "frame",
        subtitle: `${f.profile} · ${f.width} × ${f.height}`,
        imageUrl: null,
        frameFile: f.file,
      });
    };
    if (isWindowed) {
      const targetId = activeCompareRefId();
      const targetFrameId = targetId?.startsWith("frame:") ? targetId.slice(6) : null;
      if (targetFrameId && !windowFrames.some((f) => f.id === targetFrameId)) {
        const targetFrame = allFrames.find((f) => f.id === targetFrameId);
        if (targetFrame) appendFrameChoice(targetFrame);
      }
    }
    for (const f of windowFrames) appendFrameChoice(f);
    return list;
  });

  const selectedChoice = computed<CompareChoice | null>(() => {
    const all = choices();
    const targetId = activeCompareRefId();
    return all.find((c) => c.id === targetId) ?? all[0] ?? null;
  });
  const selectItems = computed(() => choices().map((choice) => ({ value: choice.id, title: choice.label })));

  const activeLiveUrl = () => {
    const f = activeFrame();
    if (!f || entry()?.source !== "rust") return null;
    return framePreviewUrl(props.slug, f.file);
  };

  const compareFrameUrl = () => {
    const sel = selectedChoice();
    if (!sel || sel.kind !== "frame" || !sel.frameFile || entry()?.source !== "rust") {
      return null;
    }
    return framePreviewUrl(props.slug, sel.frameFile);
  };

  return (
    <View
      testID="compare-reference-modal"
      class={`border border-border bg-popover absolute top-4 right-4 bottom-4 left-4 rounded-xl ${SQUIRCLE} shadow-[0_20px_60px_rgba(0,0,0,0.24)]`}
    >
      <View class="h-11 shrink-0 flex-row items-center justify-between gap-3 border-b border-hairline px-4">
        <View class="flex-row items-center gap-2 min-w-0">
          <UiIcon name="SplitView" size={14} tone="muted-foreground" />
          <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
            Compare reference
          </Text>
          <UiDivider vertical />
          <Text
            class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1"
          >
            {activeFrame()?.title ?? "No active frame"}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5">
          <UiButton
            label="Close"
            icon="X"
            size="sm"
            variant="ghost"
            onPress={closeCompareModal}
          />
        </View>
      </View>

      <View class="flex-1 min-h-0 flex-row bg-canvas">
        <View class="flex-1 min-w-0 min-h-0 border-r border-hairline p-4 gap-2">
          <View class="h-7 shrink-0 flex-row items-center justify-between gap-2">
            <Text
              class="min-w-0 shrink text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1"
            >
              {activeFrame()?.title ?? "Active frame"}
            </Text>
            <If when={Boolean(activeFrame())}>
              <Text
                class="shrink-0 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
              >
                {`${activeFrame()?.width ?? 0} × ${activeFrame()?.height ?? 0}`}
              </Text>
            </If>
          </View>

          <View
            class={`flex-1 min-h-0 overflow-hidden border border-hairline bg-card rounded-lg ${SQUIRCLE}`}
          >
            <If
              when={activeLiveUrl()}
              else={
                <View class="flex-1 items-center justify-center p-6 gap-1">
                  <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
                    {activeFrame()?.title ?? "No active frame"}
                  </Text>
                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                    {activeFrame()?.file ?? "Select a frame to compare."}
                  </Text>
                </View>
              }
            >
              {(url) => (
                <WebView
                  src={url() || undefined}
                  allowNavigation={["127.0.0.1", "localhost"]}
                  scrollable
                  onLoad={() => {
                    void colorScheme();
                  }}
                  class="flex-1"
                />
              )}
            </If>
          </View>
        </View>

        <View class="flex-1 min-w-0 min-h-0 p-4 gap-2">
          <View class="h-7 min-w-0 shrink-0 flex-row items-center justify-between gap-2">
            <UiSelect
              open={choiceMenuOpen()}
              onOpenChange={(event) => choiceMenuOpen.set(event.open)}
              accessibilityLabel="Compare to"
              disabled={choices().length === 0}
              items={selectItems()}
              value={selectedChoice()?.id ?? null}
              onChange={({ value }) => { if (value) setActiveCompareRefId(value); }}
              popupClass={`w-64 border p-1 shadow-md rounded-lg ${SQUIRCLE}`}
              itemClass="rounded-md focus:bg-field selected:bg-selection-row"
              renderItem={(item) => (
                <View class="h-7 min-w-0 flex-row items-center gap-2 px-2">
                  <UiIcon name={item.value.startsWith("frame:") ? "Frame" : "Image"} size={12} tone="icon-muted" />
                  <Text testID={`compare-choice-${item.value}`} class="min-w-0 shrink text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                    {item.title}
                  </Text>
                </View>
              )}
              trigger={
                <Button testID="compare-choice-trigger" class="h-7 min-w-0 shrink flex-row items-center gap-2 rounded-md border border-hairline bg-field px-2 hover:bg-card">
                  <Text class="min-w-0 shrink text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                    {selectedChoice()?.label ?? "Select reference"}
                  </Text>
                  <UiIcon name="ChevronDown" size={12} tone="icon-muted" />
                </Button>
              }
            />
            <If when={selectedChoice()?.kind === "frame"}>
              <Text class="min-w-0 shrink text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 max-w-[40%]">
                {selectedChoice()?.subtitle}
              </Text>
            </If>
          </View>

          <View
            class={`flex-1 min-h-0 overflow-hidden border border-hairline bg-card items-center justify-center rounded-lg ${SQUIRCLE}`}
          >
            <If
              when={selectedChoice()}
              else={
                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                  Add a reference image or select another frame to compare.
                </Text>
              }
            >
              {(sel) => (
                <If
                  when={sel().kind === "frame"}
                  else={
                    <If
                      when={
                        sel().imageUrl && failedImgUrl() !== sel().imageUrl
                          ? sel().imageUrl
                          : null
                      }
                      else={
                        <View class="items-center justify-center p-6 gap-1.5">
                          <UiIcon name="Image" size={20} tone="muted-foreground" />
                          <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
                            {sel().label}
                          </Text>
                          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                            {failedImgUrl() === sel().imageUrl
                              ? "Reference image file not found on disk yet."
                              : sel().subtitle}
                          </Text>
                        </View>
                      }
                    >
                      {(imgUrl) => (
                        <Image
                          src={imgUrl()}
                          onError={() => failedImgUrl.set(imgUrl())}
                          class="flex-1 w-full h-full object-contain"
                        />
                      )}
                    </If>
                  }
                >
                  <If
                    when={compareFrameUrl()}
                    else={
                      <View class="items-center justify-center p-6 gap-1">
                        <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
                          {sel().label}
                        </Text>
                        <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                          {sel().frameFile ?? ""}
                        </Text>
                      </View>
                    }
                  >
                    {(url) => (
                      <WebView src={url() || undefined} allowNavigation={["127.0.0.1", "localhost"]} scrollable class="flex-1 w-full" />
                    )}
                  </If>
                </If>
              )}
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
