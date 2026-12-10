import { colorScheme, Scroll, signal, Text, token, View } from "nsh";
import {
  Button,
  ColorArea,
  ColorField,
  ColorPicker,
  ColorSlider,
  ColorSwatch,
} from "nsh/base";
import { studioTokensForProject } from "../store";
import { COLOR_PICKER_SWATCHES, DEFAULT_PICKER_HEX } from "../ui/device-catalog";
import { UiIcon, UiIconButton, UiPillField, UiPopover, SQUIRCLE } from "../ui";

interface TokenOptionRow {
  id: string;
  label: string;
  sublabel?: string;
  hex: string;
  pickValue: string;
}

export function ColorTokenPopover(props: {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: string;
  displayValue: string;
  tokenLabel?: string | null;
  preferHex?: boolean;
  placement?: "left" | "bottom" | "top" | "right";
  align?: "start" | "center" | "end";
  triggerLabel: string;
  swatchToggleLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  onTextChange?: (val: string) => void;
  testID?: string;
  onPick: (cssOrHex: string) => void;
}) {
  const tab = signal<"tokens" | "picker">("tokens");
  const snap = () => studioTokensForProject(props.slug);
  const dark = () => colorScheme() === "dark";

  const resolveCssColor = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const varMatch = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i.exec(trimmed);
    if (!varMatch) return trimmed;
    const cssVar = varMatch[1];
    const role = snap().roles.find((r) => r.cssVar === cssVar);
    if (role) return (dark() ? role.darkHex : role.lightHex).toUpperCase();
    const fallback = (varMatch[2] ?? "").trim();
    if (fallback && !fallback.startsWith("var(")) return fallback;
    if (cssVar === "--border-subtle") return token("hairline");
    return null;
  };

  const swatchColor = () => resolveCssColor(props.displayValue || props.value || "") || "transparent";

  const hexValue = () => {
    const clean = resolveCssColor(props.displayValue || props.value || "") ?? "";
    if (/^#[0-9a-f]{6}$/i.test(clean)) return clean.toUpperCase();
    return DEFAULT_PICKER_HEX.toUpperCase();
  };

  const rows = (): TokenOptionRow[] => {
    const out: TokenOptionRow[] = [];
    const seen = new Set<string>();
    const activeHex = hexValue().toUpperCase();
    const activeVar = (props.value ?? "").trim();

    if (/^#[0-9A-F]{6}$/.test(activeHex)) {
      seen.add(activeHex);
    }

    for (const r of snap().roles) {
      const hex = (dark() ? r.darkHex : r.lightHex).toUpperCase();
      seen.add(hex);
      out.push({
        id: `role-${r.key}`,
        label: r.label,
        sublabel: hex,
        hex,
        pickValue: props.preferHex ? hex : `var(${r.cssVar})`,
      });
    }

    for (const sw of COLOR_PICKER_SWATCHES) {
      const upper = sw.hex.toUpperCase();
      if (seen.has(upper)) continue;
      seen.add(upper);
      out.push({
        id: `sw-${upper}`,
        label: upper,
        sublabel: sw.label,
        hex: upper,
        pickValue: upper,
      });
    }

    const matchesExisting = out.some(
      (item) =>
        item.pickValue === activeVar || item.hex.toUpperCase() === activeHex,
    );
    if (!matchesExisting && /^#[0-9A-F]{6}$/.test(activeHex)) {
      out.unshift({
        id: `custom-${activeHex}`,
        label: activeHex,
        sublabel: "Custom",
        hex: activeHex,
        pickValue: activeHex,
      });
    }

    return out;
  };

  const isRowSelected = (row: TokenOptionRow) => {
    const cur = (props.value ?? "").trim();
    const curHex = hexValue().toUpperCase();
    return cur === row.pickValue || curHex === row.hex.toUpperCase();
  };

  const swatchNode = () => (
    <Button
      disabled={props.disabled}
      accessibilityLabel={props.swatchToggleLabel ?? props.triggerLabel}
      onPress={() => {
        if (!props.disabled) props.onOpenChange(!props.open);
      }}
      class={`size-3.5 shrink-0 border border-hairline rounded-sm ${SQUIRCLE}`}
      style={{ backgroundColor: swatchColor() }}
    />
  );

  return (
    <UiPopover
      open={props.open}
      onOpenChange={(e) => {
        props.onOpenChange(e.open);
        if (!e.open) tab.set("tokens");
      }}
      placement={props.placement ?? "left"}
      align={props.align ?? "start"}
      offset={6}
      closeOnEscape
      closeOnPressOutside
      popupClass={`w-60 gap-2 border p-2.5 shadow-md rounded-xl ${SQUIRCLE}`}
      trigger={
        <If
          when={Boolean(props.onTextChange)}
          else={
            <Button
              testID={props.testID}
              disabled={props.disabled}
              accessibilityLabel={props.triggerLabel}
              class={`flex-1 h-7 flex-row items-center gap-2 border bg-field px-2 hover:bg-muted rounded-md ${SQUIRCLE}`}
              classList={{
                "border-ring": props.open,
                "border-hairline": !props.open,
                "opacity-50": Boolean(props.disabled),
              }}
            >
              <View
                class="shrink-0 border border-hairline size-3.5 rounded-sm"
                style={{
                  backgroundColor: swatchColor(),
                }}
              />
              <Text
                class="flex-1 text-left text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 tabular-nums"
              >
                {props.tokenLabel
                  ? `${props.tokenLabel} · ${props.displayValue || ""}`
                  : props.displayValue || "Transparent"}
              </Text>
            </Button>
          }
        >
          <View class="flex-1">
            <UiPillField
              value={props.displayValue}
              disabled={props.disabled}
              placeholder={props.placeholder}
              accessibilityLabel={props.triggerLabel}
              trailingText={props.tokenLabel ?? null}
              leading={swatchNode()}
              onChange={(val) => props.onTextChange?.(val)}
            />
          </View>
        </If>
      }
    >
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-1.5">
          <View class="flex-row items-center gap-1.5">
            <Text class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}>Theme</Text>
            <Button
              accessibilityLabel="Toggle color picker mode"
              class="rounded px-1.5 py-0.5 hover:bg-muted"
              classList={{
                "bg-muted": tab() === "picker",
              }}
              onPress={() => tab.set(tab() === "tokens" ? "picker" : "tokens")}
            >
              <Text class="text-(--type-control-size)/(--type-control-leading)"
                classList={{
                  "text-foreground": tab() === "picker",
                  "text-muted-foreground": tab() !== "picker",
                }}
              >
                {tab() === "picker" ? "Tokens" : "Custom"}
              </Text>
            </Button>
          </View>
          <UiIconButton
            icon="X"
            accessibilityLabel="Close color picker"
            size={12}
            onPress={() => props.onOpenChange(false)}
          />
        </View>

        <If
          when={tab() === "tokens"}
          else={
            <View class="gap-2">
              <ColorPicker
                value={hexValue()}
                format="hex"
                onChange={(ev) => props.onPick(ev.formatted)}
                onChangeEnd={(ev) => props.onPick(ev.formatted)}
              >
                <View class="gap-2">
                  <ColorArea
                    class="h-28 w-full"
                    panelClass="rounded-md"
                    thumbClass="size-4 rounded-full border-2 border-switch-thumb shadow-xs"
                  />
                  <ColorSlider
                    channel="hue"
                    class="h-5 w-full justify-center"
                    trackClass="h-3 w-full rounded-full"
                    thumbClass="h-3.5 w-5 rounded-full border-2 border-switch-thumb shadow-xs"
                  />
                  <ColorSlider
                    channel="alpha"
                    class="h-5 w-full justify-center"
                    trackClass="h-3 w-full rounded-full"
                    thumbClass="h-3.5 w-5 rounded-full border-2 border-switch-thumb shadow-xs"
                  />
                  <View class="flex-row items-center gap-2 pt-0.5">
                    <ColorSwatch class="size-6 shrink-0 rounded-md border border-hairline" />
                    <ColorField
                      format="hex"
                      class="flex-1 h-7 border border-hairline bg-field px-2 text-foreground text-(--type-control-size)/(--type-control-leading) rounded-md"
                    />
                  </View>
                </View>
              </ColorPicker>
            </View>
          }
        >
          <Scroll class="max-h-52.5">
            <View class="gap-0.5">
              <Each of={rows()} key={(r) => r.id}>
                {(row) => {
                  const active = () => isRowSelected(row());
                  return (
                    <Button
                      class={`flex-row items-center justify-between gap-2 px-2 py-1.5 hover:bg-muted rounded-lg ${SQUIRCLE}`}
                      classList={{
                        "bg-muted": active(),
                      }}
                      onPress={() => {
                        props.onPick(row().pickValue);
                        props.onOpenChange(false);
                      }}
                    >
                      <View class="flex-row items-center gap-2 min-w-0 flex-1">
                        <View
                          class="shrink-0 border border-hairline size-4 rounded-sm"
                          style={{ backgroundColor: row().hex }}
                        />
                        <Text
                          class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 tabular-nums"
                        >
                          {row().label}
                        </Text>
                        <If
                          when={
                            row().sublabel && row().sublabel !== row().label
                          }
                        >
                          <Text
                            class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
                          >
                            {row().sublabel}
                          </Text>
                        </If>
                      </View>
                      <If when={active()}>
                        <UiIcon name="Check" size={13} tone="accent" />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </If>
      </View>
    </UiPopover>
  );
}
