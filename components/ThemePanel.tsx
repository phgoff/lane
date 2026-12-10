import { Scroll, signal, Text, token, View } from "nsh";
import {
  Button,
  ColorArea,
  ColorField,
  ColorPicker,
  ColorSlider,
  ColorSwatch,
} from "nsh/base";
import {
  applyStudioToken,
  currentThemePreviewMode,
  setThemePreviewMode,
  studioTokensForProject,
} from "../store";
import { UiIconButton, UiSectionTitle, UiSegmented, UiPopover, SQUIRCLE } from "../ui";

const TOKEN_GROUPS = [
  { raw: "Surfaces", title: "Surfaces" },
  { raw: "Text and borders", title: "Text & borders" },
  { raw: "Controls and actions", title: "Controls & actions" },
] as const;

export function ThemePanel(props: {
  slug: string;
  onTokenApplied?: (cssVar: string, hex: string) => void;
}) {
  const selectedRoleKey = signal<string>("accent");
  const openPopoverKey = signal<string | null>(null);

  const snapshot = () => studioTokensForProject(props.slug);
  const mode = () => currentThemePreviewMode();

  const primaryContrast = () =>
    mode() === "dark"
      ? snapshot().primaryContrastDark
      : snapshot().primaryContrastLight;

  const secondaryContrast = () =>
    mode() === "dark"
      ? snapshot().secondaryContrastDark
      : snapshot().secondaryContrastLight;

  return (
    <View class="flex-1 min-h-0 gap-2 p-3">
      <UiSegmented
        dense
        options={[
          { id: "light", label: "Light" },
          { id: "dark", label: "Dark" },
        ]}
        value={mode()}
        onChange={setThemePreviewMode}
      />

      <View class="flex-row items-center justify-between px-1">
        <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">Contrast</Text>
        <Text
          class="text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
        >
          {`${primaryContrast().toFixed(1)}:1 · ${secondaryContrast().toFixed(1)}:1`}
        </Text>
      </View>

      <Scroll class="flex-1 min-h-0">
        <View class="gap-2.5 pb-2">
          <Each of={TOKEN_GROUPS} key={(g) => g.raw}>
            {(group) => (
              <View class="gap-0.5">
                <UiSectionTitle title={group().title} />
                <Each
                  of={snapshot().roles.filter((r) => r.group === group().raw)}
                  key={(r) => r.key}
                >
                  {(role) => {
                    const hex = () =>
                      mode() === "dark" ? role().darkHex : role().lightHex;
                    const oklch = () =>
                      mode() === "dark" ? role().darkOklch : role().lightOklch;
                    const isOpen = () => openPopoverKey() === role().key;
                    const isSelected = () => selectedRoleKey() === role().key;

                    return (
                      <UiPopover
                        open={isOpen()}
                        onOpenChange={(e) => {
                          if (e.open) {
                            selectedRoleKey.set(role().key);
                            openPopoverKey.set(role().key);
                          } else if (openPopoverKey() === role().key) {
                            openPopoverKey.set(null);
                          }
                        }}
                        placement="left"
                        align="start"
                        offset={10}
                        closeOnEscape
                        closeOnPressOutside
                        popupClass={`w-64 gap-2.5 border p-3 rounded-xl ${SQUIRCLE} shadow-md`}
                        trigger={
                          <Button
                            onPress={() => {
                              selectedRoleKey.set(role().key);
                            }}
                            accessibilityLabel={`Edit ${role().label}`}
                            class={`h-6 w-full flex-row items-center justify-between px-1.5 rounded-md ${SQUIRCLE}`}
                            classList={{
                              "bg-selection-row": isSelected() || isOpen(),
                              "hover:bg-field": !isSelected() && !isOpen(),
                            }}
                          >
                            <View class="flex-row items-center gap-2 flex-1 min-w-0">
                              <View
                                class={`size-3.5 shrink-0 border border-input rounded-sm ${SQUIRCLE}`}
                                style={{ backgroundColor: hex() }}
                              />
                              <Text
                                class="flex-1 text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1"
                              >
                                {role().label}
                              </Text>
                            </View>
                            <Text
                              class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
                            >
                              {hex()}
                            </Text>
                          </Button>
                        }
                      >
                        <View testID="theme-color-popover" class="gap-2">
                          <View class="flex-row items-center justify-between gap-2">
                            <Text
                              class={`flex-1 text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
                            >
                              {`${role().label} · ${role().cssVar}`}
                            </Text>
                            <UiIconButton
                              icon="X"
                              size={12}
                              accessibilityLabel="Close color picker"
                              onPress={() => openPopoverKey.set(null)}
                            />
                          </View>

                          <ColorPicker
                            value={hex()}
                            format="hex"
                            onChangeEnd={(e) => {
                              const nextHex = e.formatted || e.value;
                              if (nextHex) {
                                applyStudioToken(
                                  props.slug,
                                  mode(),
                                  role().key,
                                  nextHex,
                                );
                                props.onTokenApplied?.(role().cssVar, nextHex);
                              }
                            }}
                          >
                            <View class="gap-2">
                              <ColorArea
                                testID="theme-color-area"
                                class="h-28 w-full"
                                panelClass="rounded-md"
                                thumbClass="size-4 rounded-full border-2 border-switch-thumb shadow-xs"
                              />
                              <ColorSlider
                                channel="hue"
                                class="h-5 w-full justify-center"
                                trackClass="h-3 w-full rounded-full"
                                thumbClass="h-3.5 w-5 rounded-full border-2 border-switch-thumb shadow-xs"
                                fillThumb
                              />
                              <View class="flex-row items-center gap-2">
                                <ColorSwatch class="size-6 rounded-md border border-input" />
                                <ColorField class="flex-1 h-7 border border-hairline bg-field px-2 text-foreground text-(--type-caption-size)/(--type-caption-leading) rounded-md" />
                              </View>
                            </View>
                          </ColorPicker>

                          <Text
                            class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
                          >
                            {oklch()}
                          </Text>
                        </View>
                      </UiPopover>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
