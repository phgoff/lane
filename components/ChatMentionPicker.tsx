import { effect, Scroll, signal, Text, token, View, windowSize, type ScrollRef } from "nsh";
import { Button } from "nsh/base";
import { UiIcon, UiIconButton, SQUIRCLE } from "../ui";
import { glassStyle } from "../ui/glass";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";

export interface ComposerMentionTrigger {
  query: string;
  tokenStart: number;
  tokenEnd: number;
}

export interface ChatMentionItem {
  kind: "frame" | "reference";
  id: string;
  title: string;
  meta: string;
  token: string;
  hidden?: boolean;
}

const ROW_STEP = 34; // 32px row + 2px gap
const HEADER_HEIGHT = 36;
const FOOTER_HEIGHT = 28;
const MAX_LIST_HEIGHT = 256;

/**
 * Matches a trailing `@query` trigger at start of draft or after whitespace.
 * Stops at whitespace and ignores colons so already-inserted `@frame:...` / `@ref:...` tokens do not re-open the picker.
 */
export function parseComposerMentionTrigger(draft: string): ComposerMentionTrigger | null {
  const match = draft.match(/(?:^|\s)@([A-Za-z0-9._-]*)$/);
  if (!match) return null;
  const full = match[0];
  const query = match[1] ?? "";
  const leadingWs = full.length - 1 - query.length;
  const tokenStart = (match.index ?? 0) + leadingWs;
  return {
    query,
    tokenStart,
    tokenEnd: draft.length,
  };
}

/**
 * Replaces the matched `@query` token with the selected `@frame:<id> ` or `@ref:<id> ` mention.
 */
export function replaceComposerMentionTrigger(
  draft: string,
  trigger: Pick<ComposerMentionTrigger, "tokenStart" | "tokenEnd">,
  mentionToken: string,
): string {
  const before = draft.slice(0, trigger.tokenStart);
  const after = draft.slice(trigger.tokenEnd);
  if (!after.trim()) {
    return `${before}${mentionToken} `;
  }
  return `${before}${mentionToken} ${after.replace(/^\s+/, "")}`;
}

function fuzzySubsequenceScore(needle: string, haystack: string): number | null {
  let ni = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      if (firstMatch === -1) firstMatch = hi;
      lastMatch = hi;
      ni++;
    }
  }
  if (ni !== needle.length) return null;
  const span = Math.max(0, lastMatch - firstMatch + 1 - needle.length);
  return Math.max(10, 350 - span * 8 - firstMatch * 2);
}

function scoreField(valueLower: string, queryLower: string): number {
  if (valueLower === queryLower) return 1000;
  if (valueLower.startsWith(queryLower)) return 850 - Math.min(100, valueLower.length);

  const segments = valueLower.split(/[\s\-_./]+/);
  for (let i = 0; i < segments.length; i++) {
    if (segments[i]?.startsWith(queryLower)) {
      return 700 - i * 20 - Math.min(50, valueLower.length);
    }
  }

  const idx = valueLower.indexOf(queryLower);
  if (idx >= 0) return 550 - idx * 4;

  const fuzzy = fuzzySubsequenceScore(queryLower, valueLower);
  if (fuzzy !== null) return fuzzy;

  return -1;
}

export function filterMentionItems(
  items: readonly ChatMentionItem[],
  rawQuery: string,
  limit = 25,
): ChatMentionItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return items.slice(0, limit);
  }
  const scored: Array<{ item: ChatMentionItem; score: number; order: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const titleScore = scoreField(item.title.toLowerCase(), query);
    const idScore = scoreField(item.id.toLowerCase(), query);
    const kindHint = item.kind === "reference" ? "reference" : "frame";
    const kindScore = kindHint.startsWith(query) ? 180 : -1;
    const best = Math.max(titleScore, idScore, kindScore);
    if (best >= 0) {
      const visibleBonus = item.hidden ? 0 : 5;
      scored.push({ item, score: best + visibleBonus, order: i });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, limit).map((entry) => entry.item);
}

export function ChatMentionPicker(props: {
  open: boolean;
  docked: boolean;
  bottomOffset: number;
  query: string;
  totalCount: number;
  items: ChatMentionItem[];
  selectedIndex: number;
  onHoverIndex: (index: number) => void;
  onSelect: (item: ChatMentionItem) => void;
  onClose: () => void;
}) {
  const popoverHeight = () => {
    const available = Math.max(156, windowSize().height - props.bottomOffset - 120);
    const maxH = Math.min(HEADER_HEIGHT + FOOTER_HEIGHT + MAX_LIST_HEIGHT, available);
    const count = props.items.length;
    if (count === 0) return Math.min(maxH, 136);
    const listH = Math.min(MAX_LIST_HEIGHT, count * ROW_STEP + 12);
    return Math.min(maxH, HEADER_HEIGHT + FOOTER_HEIGHT + listH);
  };

  let listScroll: ScrollRef | undefined;
  let scrollY = 0;
  const viewportH = signal(MAX_LIST_HEIGHT);

  const ensureSelectedVisible = (index: number, visHeight: number) => {
    if (!listScroll) return;
    const itemTop = 6 + index * ROW_STEP;
    const itemBottom = itemTop + 32;
    const visH = Math.max(ROW_STEP, visHeight);
    let nextY = scrollY;
    if (itemTop < scrollY + 6) {
      nextY = Math.max(0, itemTop - 6);
    } else if (itemBottom > scrollY + visH - 6) {
      nextY = Math.max(0, itemBottom - visH + 6);
    }
    if (nextY !== scrollY) {
      scrollY = nextY;
      listScroll.scrollTo({ y: nextY, animated: false });
    }
  };

  effect(() => {
    if (!props.open || props.items.length === 0) {
      scrollY = 0;
      return;
    }
    const visHeight = viewportH();
    const idx = Math.max(0, Math.min(props.items.length - 1, props.selectedIndex));
    ensureSelectedVisible(idx, visHeight);
  });

  const countLabel = () => {
    const q = props.query.trim();
    if (q) {
      const n = props.items.length;
      return n === 1 ? "1 match" : `${n} matches`;
    }
    const total = props.totalCount;
    return total === 1 ? "1 item" : `${total} items`;
  };

  return (
    <If when={props.open}>
      <View
        testID="chat-mention-picker"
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
                Mention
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
                testID="chat-mention-picker-count"
                class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums"
              >
                {countLabel()}
              </Text>
              <UiIconButton
                icon="X"
                size={11}
                class="size-5 rounded-md hover:bg-muted"
                accessibilityLabel="Close mention picker"
                tooltip="Close (Esc)"
                onPress={props.onClose}
              />
            </View>
          </View>

          <If
            when={props.items.length > 0}
            else={
              <View class="flex-1 min-h-0 items-center justify-center px-4 gap-1">
                <Text
                  class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}
                >
                  {props.totalCount === 0 ? "No frames or references" : "No matching items"}
                </Text>
                <Text class="text-center text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-2">
                  {props.totalCount === 0
                    ? "Add a frame or drop a reference onto this page."
                    : `No frame or reference matches "${props.query.trim()}".`}
                </Text>
              </View>
            }
          >
            <Scroll
              ref={(node) => { listScroll = node; }}
              testID="chat-mention-picker-list"
              scrollbar={SUBTLE_SCROLLBAR_THEME}
              onLayout={({ bounds }) => { if (bounds.size.height > 0 && viewportH() !== bounds.size.height) viewportH.set(bounds.size.height); }}
              onScroll={({ offset }) => { scrollY = offset.y; }}
              class="flex-1 min-h-0"
              contentClass="py-1.5 px-1.5 gap-0.5"
            >
              <Each of={props.items} key={(item) => `${item.kind}:${item.id}`}>
                {(item, idx) => {
                  const isActive = () => idx() === props.selectedIndex;

                  return (
                    <Button
                      testID={`chat-mention-row-${item().kind}-${item().id}`}
                      accessibilityLabel={`Mention ${item().title}`}
                      accessibilityState={{ selected: isActive() }}
                      onMouseEnter={() => props.onHoverIndex(idx())}
                      onPress={() => props.onSelect(item())}
                      class={`h-8 w-full min-w-0 px-2 rounded-lg ${SQUIRCLE} flex-row items-center justify-between gap-2`}
                      classList={{
                        "bg-selection-row": isActive(),
                        "bg-transparent": !isActive(),
                        "hover:bg-field": !isActive(),
                        "opacity-60": Boolean(item().hidden),
                      }}
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <UiIcon
                          name={item().kind === "frame" ? "Frame" : "Image"}
                          size={13}
                          tone={isActive() ? "foreground" : "icon-muted"}
                        />
                        <Text
                          class={`flex-1 min-w-0 text-left text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
                        >
                          {item().title}
                        </Text>
                      </View>
                      <Text class="shrink-0 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
                        {item().meta}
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
              @
            </Text>
          </View>
        </View>
      </View>
    </If>
  );
}
