import { Scroll, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import {
  DEVICE_GROUPS,
  type DeviceGroup,
  type DevicePresetSpec,
  profilesForGroup,
} from "../ui/device-catalog";
import { UiIcon, SQUIRCLE } from "../ui";

export function FramePresetMenu(props: {
  onSelectPreset: (spec: DevicePresetSpec) => void;
}) {
  const activeGroup = signal<DeviceGroup>("Phone");
  const presets = () => profilesForGroup(activeGroup());

  return (
    <View
      testID="frame-preset-menu"
      class="flex-row gap-0 bg-transparent w-102.5 h-70"
    >
      <View
        class="w-40 shrink-0 border-r border-hairline p-1.5 gap-0.5 h-70"
      >
        <Text
          class="px-2 py-1 text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1"
        >
          Frame
        </Text>
        <Each of={[...DEVICE_GROUPS]} key={(g) => g}>
          {(group) => {
            const isActive = () => activeGroup() === group();
            return (
              <Button
                accessibilityLabel={`${group()} presets`}
                onMouseEnter={() => activeGroup.set(group())}
                onPress={() => activeGroup.set(group())}
                class={`h-7 flex-row items-center justify-between gap-2 px-2 rounded-[7px] ${SQUIRCLE}`}
                classList={{
                  "bg-muted": isActive(),
                  "hover:bg-field": !isActive(),
                }}
              >
                <Text
                  class={`flex-1 text-left text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token(isActive() ? "weight-emphasis" : "weight-regular")}]`}
                >
                  {group()}
                </Text>
                <UiIcon name="ChevronRight" size={11} tone="icon-muted" />
              </Button>
            );
          }}
        </Each>
      </View>

      {/* Right Preset Sizes Column — fixed height prevents layout shift across categories */}
      <Scroll class="flex-1 p-1.5 h-70">
        <View class="gap-0.5">
          <Each of={presets()} key={(spec) => spec.id}>
            {(spec) => (
              <Button
                accessibilityLabel={`Add ${spec().label} (${spec().width} by ${spec().height})`}
                onPress={() => props.onSelectPreset(spec())}
                class={`h-7 flex-row items-center justify-between gap-3 px-2.5 hover:bg-muted rounded-[7px] ${SQUIRCLE}`}
              >
                <Text
                  class="flex-1 text-left text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1"
                >
                  {spec().label}
                </Text>
                <Text
                  class="shrink-0 text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1 tabular-nums"
                >
                  {spec().approximate
                    ? `${spec().width} × ${spec().height} ≈`
                    : `${spec().width} × ${spec().height}`}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
