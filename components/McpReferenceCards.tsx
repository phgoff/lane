import { computed, effect, Image, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { cardThumbnailUrl } from "../store";
import type { McpSearchCard } from "../types";
import { toolTooltip, UiIcon, SQUIRCLE } from "../ui";

type GridMode = "collapsed" | "preview" | "all";
const PLATFORM_BADGES: Record<string, string> = { ios: "iOS", web: "Web", site: "Site" };
const captionCls = "text-(--type-caption-size)/(--type-caption-leading)";

function formatPlatformBadge(platform?: string): string | null {
  const trimmed = platform?.trim();
  return trimmed ? (PLATFORM_BADGES[trimmed.toLowerCase()] ?? trimmed) : null;
}

function cardSecondaryCaption(card: McpSearchCard): string {
  const app = card.app?.trim();
  if (app) {
    const title = card.title.trim();
    if (title && title.toLowerCase() !== app.toLowerCase()) return title;
    return card.pattern?.trim() || card.summary?.trim() || "";
  }
  return [card.pattern?.trim(), card.summary?.trim()].filter(Boolean).join(" · ");
}

function chunkCardRows(cards: McpSearchCard[]): Array<{ key: string; items: McpSearchCard[] }> {
  const rows: Array<{ key: string; items: McpSearchCard[] }> = [];
  for (let i = 0; i < cards.length; i += 2) {
    const pair = cards.slice(i, i + 2);
    rows.push({ key: pair.map((c) => c.id).join("|"), items: pair });
  }
  return rows;
}

function McpReferenceCardItem(props: {
  slug: string; card: McpSearchCard;
  onAttachPrompt: (card: McpSearchCard) => void; onAttachFrame: (card: McpSearchCard) => void; onPreview: (card: McpSearchCard) => void;
}) {
  const imgFailed = signal(false);
  const thumbnailUrl = computed(() => cardThumbnailUrl(props.slug, props.card));
  effect(() => { void thumbnailUrl(); imgFailed.set(false); });
  const primaryTitle = () => props.card.app?.trim() || props.card.title;
  const secondary = () => cardSecondaryCaption(props.card);
  const badge = () => formatPlatformBadge(props.card.platform);

  return (
    <View testID={`mcp-card-${props.card.id}`} class={`flex-1 min-w-0 overflow-hidden border border-hairline bg-card rounded-lg ${SQUIRCLE}`}>
      <Button
        testID={`mcp-card-preview-${props.card.id}`} accessibilityLabel={`Preview ${primaryTitle()}`}
        tooltip={toolTooltip("Click to preview reference")} onPress={() => props.onPreview(props.card)}
        class="w-full h-[108px] overflow-hidden bg-field border-b border-hairline items-center justify-center cursor-pointer"
      >
        <If
          when={Boolean(thumbnailUrl()) && !imgFailed()}
          else={
            <View class="items-center justify-center gap-1 px-2">
              <UiIcon name="Image" size={16} tone="icon-muted" />
              <Text class={`text-muted-foreground text-center ${captionCls} line-clamp-1`}>{props.card.app || "Reference"}</Text>
            </View>
          }
        >
          <Image src={thumbnailUrl() ?? ""} onError={() => imgFailed.set(true)} class="w-full h-full object-cover object-top-left" />
        </If>
      </Button>
      <View class="p-1.5 gap-1">
        <View class="gap-0.5 min-w-0">
          <View class="flex-row items-center justify-between gap-1 min-w-0">
            <Text class={`flex-1 min-w-0 text-foreground ${captionCls} line-clamp-1 font-[${token("weight-emphasis")}]`}>{primaryTitle()}</Text>
            <If when={Boolean(badge())}>
              <View class="shrink-0 rounded px-1 py-0.5 bg-field border border-hairline">
                <Text class="text-muted-foreground text-[10px] leading-[12px]">{badge() ?? ""}</Text>
              </View>
            </If>
          </View>
          <If when={Boolean(secondary())}>
            <Text class="text-muted-foreground text-[11px] leading-[15px] line-clamp-1">{secondary()}</Text>
          </If>
        </View>
        <View class="flex-row items-center gap-1">
          <Button
            testID={`mcp-card-prompt-${props.card.id}`} accessibilityLabel="Attach to prompt" tooltip={toolTooltip("Attach to prompt (@ref)")}
            onPress={() => props.onAttachPrompt(props.card)}
            class={`flex-1 min-w-0 h-6 flex-row items-center justify-center gap-1 px-1.5 rounded-md ${SQUIRCLE} border border-hairline bg-field hover:bg-muted`}
          >
            <UiIcon name="Plus" size={10.5} tone="icon-muted" />
            <Text class="text-foreground text-[11px] leading-[14px] line-clamp-1">Prompt</Text>
          </Button>
          <Button
            testID={`mcp-card-canvas-${props.card.id}`} accessibilityLabel="Pin to canvas" tooltip={toolTooltip("Pin to canvas")}
            onPress={() => props.onAttachFrame(props.card)}
            class={`flex-1 min-w-0 h-6 flex-row items-center justify-center gap-1 px-1.5 rounded-md ${SQUIRCLE} border border-hairline bg-field hover:bg-muted`}
          >
            <UiIcon name="Frame" size={10.5} tone="icon-muted" />
            <Text class="text-foreground text-[11px] leading-[14px] line-clamp-1">Canvas</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

export function McpReferenceCardGrid(props: {
  slug: string; cards: McpSearchCard[];
  onAttachPrompt: (card: McpSearchCard) => void; onAttachFrame: (card: McpSearchCard) => void; onPreview: (card: McpSearchCard) => void;
}) {
  const mode = signal<GridMode>("preview");
  const hasOverflow = () => props.cards.length > 2;
  const visibleCards = computed(() => (mode() === "preview" && hasOverflow() ? props.cards.slice(0, 2) : props.cards));
  const rows = computed(() => chunkCardRows(visibleCards()));

  return (
    <View testID="mcp-cards-grid" class="gap-1.5 pt-0.5">
      <If when={hasOverflow()}>
        <View class="flex-row items-center justify-between gap-2">
          <Button
            accessibilityLabel={mode() === "collapsed" ? "Expand references" : "Collapse references"}
            onPress={() => mode.update((m) => (m === "collapsed" ? "preview" : "collapsed"))}
            class="self-start min-h-5 flex-row items-center gap-1 rounded-md hover:opacity-80"
          >
            <UiIcon name={mode() === "collapsed" ? "ChevronRight" : "ChevronDown"} size={11} tone="icon-muted" />
            <Text class={`text-muted-foreground ${captionCls} tabular-nums`}>{`References · ${props.cards.length}`}</Text>
          </Button>
          <If when={mode() !== "collapsed"}>
            <Button
              accessibilityLabel={mode() === "all" ? "Show fewer references" : `Show all ${props.cards.length} references`}
              onPress={() => mode.update((m) => (m === "all" ? "preview" : "all"))}
              class="min-h-5 px-1.5 rounded-md hover:bg-muted/70"
            >
              <Text class={`text-muted-foreground ${captionCls} tabular-nums`}>
                {mode() === "all" ? "Show fewer" : `Show all ${props.cards.length}`}
              </Text>
            </Button>
          </If>
        </View>
      </If>
      <If when={mode() !== "collapsed"}>
        <View class="gap-1.5">
          <Each of={rows()} key={(row) => row.key}>
            {(row) => (
              <View class="flex-row items-stretch gap-1.5">
                <Each of={row().items} key={(card) => card.id}>
                  {(card) => (
                    <McpReferenceCardItem
                      slug={props.slug} card={card()}
                      onAttachPrompt={props.onAttachPrompt} onAttachFrame={props.onAttachFrame} onPreview={props.onPreview}
                    />
                  )}
                </Each>
                <If when={row().items.length === 1}><View class="flex-1 min-w-0" /></If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
