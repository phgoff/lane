import { effect, Scroll, signal, Text, token, View, windowSize, type ScrollRef } from "nsh";
import { Button } from "nsh/base";
import type { SkillSummary } from "../types";
import { toolTooltip, UiIconButton, SQUIRCLE } from "../ui";
import { glassStyle } from "../ui/glass";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";

const ROW_HEIGHT = 46;
const ROW_STEP = 48; // 46px row + 2px gap
const LIST_PAD_Y = 6;
const HEADER_HEIGHT = 36;
const FOOTER_HEIGHT = 28;
const MAX_LIST_HEIGHT = 288;

export function ChatSkillPicker(props: {
  open: boolean;
  docked: boolean;
  bottomOffset: number;
  query: string;
  totalCount: number;
  skills: SkillSummary[];
  selectedIndex: number;
  onHoverIndex: (index: number) => void;
  onSelect: (skill: SkillSummary) => void;
  onClose: () => void;
}) {
  const popoverHeight = () => {
    const available = Math.max(176, windowSize().height - props.bottomOffset - 120);
    const maxH = Math.min(HEADER_HEIGHT + FOOTER_HEIGHT + MAX_LIST_HEIGHT, available);
    const count = props.skills.length;
    if (count === 0) return Math.min(maxH, 148);
    const listH = Math.min(MAX_LIST_HEIGHT, count * ROW_STEP + 12);
    return Math.min(maxH, HEADER_HEIGHT + FOOTER_HEIGHT + listH);
  };

  let listScroll: ScrollRef | undefined;
  let scrollY = 0;
  const viewportH = signal(MAX_LIST_HEIGHT);

  const ensureSelectedVisible = (index: number, visHeight: number) => {
    if (!listScroll) return;
    const itemTop = LIST_PAD_Y + index * ROW_STEP;
    const itemBottom = itemTop + ROW_HEIGHT;
    const visH = Math.max(ROW_STEP, visHeight);
    let nextY = scrollY;
    if (itemTop < scrollY + LIST_PAD_Y) {
      nextY = Math.max(0, itemTop - LIST_PAD_Y);
    } else if (itemBottom > scrollY + visH - LIST_PAD_Y) {
      nextY = Math.max(0, itemBottom - visH + LIST_PAD_Y);
    }
    if (nextY !== scrollY) {
      scrollY = nextY;
      listScroll.scrollTo({ y: nextY, animated: false });
    }
  };

  effect(() => {
    if (!props.open || props.skills.length === 0) {
      scrollY = 0;
      return;
    }
    const visHeight = viewportH();
    const idx = Math.max(0, Math.min(props.skills.length - 1, props.selectedIndex));
    ensureSelectedVisible(idx, visHeight);
  });

  const countLabel = () => {
    const q = props.query.trim();
    if (q) {
      const n = props.skills.length;
      return n === 1 ? "1 match" : `${n} matches`;
    }
    const total = props.totalCount;
    return total === 1 ? "1 skill" : `${total} skills`;
  };

  return (
    <If when={props.open}>
      <View
        testID="chat-skill-picker"
        focusable={false}
        onPressDown={() => {}}
        class={`min-h-0 border absolute z-50 rounded-xl ${SQUIRCLE} shadow-md overflow-hidden`}
        style={{
          ...glassStyle(),
          left: props.docked ? 12 : 0,
          right: props.docked ? 12 : 0,
          bottom: props.bottomOffset,
          height: popoverHeight(),
        }}
      >
        <View class="flex-1 min-h-0">
          <View class="h-9 shrink-0 flex-row items-center justify-between gap-2 border-b border-hairline px-2.5">
            <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
              <Text
                class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}
              >
                Skills
              </Text>
              <If when={Boolean(props.query.trim())}>
                <View class="rounded-md bg-field px-1.5 py-0.5 border border-hairline max-w-[140px]">
                  <Text class="text-muted-foreground text-[11px] leading-[13px] line-clamp-1">
                    {props.query.trim()}
                  </Text>
                </View>
              </If>
            </View>

            <View class="flex-row items-center gap-1 shrink-0">
              <Text
                testID="chat-skill-picker-count"
                class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums"
              >
                {countLabel()}
              </Text>
              <UiIconButton
                icon="X"
                size={11}
                class="size-5 rounded-md hover:bg-muted"
                accessibilityLabel="Close skills picker"
                tooltip="Close (Esc)"
                onPress={props.onClose}
              />
            </View>
          </View>

          <If
            when={props.skills.length > 0}
            else={
              <View class="flex-1 min-h-0 items-center justify-center px-4 gap-1">
                <Text
                  class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}
                >
                  {props.totalCount === 0 ? "No skills found" : "No matching skills"}
                </Text>
                <Text class="text-center text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-2">
                  {props.totalCount === 0
                    ? "Add SKILL.md folders under .agents/skills or ~/.agents/skills."
                    : `No skill matches "${props.query.trim()}".`}
                </Text>
              </View>
            }
          >
            <Scroll
              ref={(node) => { listScroll = node; }}
              testID="chat-skill-picker-list"
              scrollbar={SUBTLE_SCROLLBAR_THEME}
              onLayout={({ bounds }) => { if (bounds.size.height > 0 && viewportH() !== bounds.size.height) viewportH.set(bounds.size.height); }}
              onScroll={({ offset }) => { scrollY = offset.y; }}
              class="flex-1 min-h-0"
              contentClass="py-1.5 px-1.5 gap-0.5"
            >
              <Each of={props.skills} key={(skill) => `${skill.scope}:${skill.name}`}>
                {(skill, idx) => {
                  const isActive = () => idx() === props.selectedIndex;
                  const isProject = () => skill().scope === "project";
                  const fullTooltip = () => {
                    const desc = skill().description.trim();
                    const origin = isProject() ? "Project" : skill().source;
                    return desc ? `$${skill().name} (${origin})\n${desc}` : `$${skill().name} (${origin})`;
                  };

                  return (
                    <Button
                      testID={`chat-skill-row-${skill().name}`}
                      accessibilityLabel={`Attach skill ${skill().name}`}
                      accessibilityState={{ selected: isActive() }}
                      tooltip={toolTooltip(fullTooltip(), "right")}
                      onMouseEnter={() => props.onHoverIndex(idx())}
                      onPress={() => props.onSelect(skill())}
                      class={`h-[46px] w-full min-w-0 px-2.5 py-1 rounded-lg ${SQUIRCLE} justify-center gap-0.5`}
                      classList={{
                        "bg-selection-row": isActive(),
                        "bg-transparent": !isActive(),
                        "hover:bg-field": !isActive(),
                      }}
                    >
                      <View class="w-full min-w-0 flex-row items-center justify-between gap-2">
                        <Text
                          class={`flex-1 min-w-0 text-left text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
                        >
                          {`$${skill().name}`}
                        </Text>
                        <If when={isProject()}>
                          <View class="shrink-0 rounded px-1.5 py-0.5 border bg-accent/12 border-accent/25">
                            <Text class="text-[10px] leading-[12px] text-accent">
                              Project
                            </Text>
                          </View>
                        </If>
                      </View>
                      <Text class="w-full min-w-0 text-left text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                        {skill().description || `Skill from ${skill().source}`}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </Scroll>
          </If>

          <View class="h-7 shrink-0 flex-row items-center justify-between gap-2 border-t border-hairline px-2.5">
            <Text class="text-muted-foreground text-[11px] leading-[14px] line-clamp-1">
              ↑↓ navigate · ↵ insert · Esc close
            </Text>
            <Text class="shrink-0 text-muted-foreground text-[11px] leading-[14px]">
              $ or /
            </Text>
          </View>
        </View>
      </View>
    </If>
  );
}
