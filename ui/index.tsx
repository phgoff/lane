import { glassStyle } from "./glass";
import { SQUIRCLE } from "./platform";
import { cleanup, type JSX, type MouseEvent, signal, Text, token, View } from "nsh";
import { Button, Input, Popover, Select, Tooltip, type PopoverProps, type SelectProps } from "nsh/base";
import { type IconName, type IconTone, UiIcon } from "./Icons";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive";
export type ButtonSize = "sm" | "md" | "icon";

export function toolTooltip(
  text: string | undefined,
  placement: "top" | "bottom" | "right" = "bottom",
) {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const match = /^(.*?)\s*\(([^)]{1,20})\)$/.exec(trimmed);
  const isShortShortcut = Boolean(match && trimmed.length <= 56);
  const labelPart = isShortShortcut && match ? match[1] : trimmed;
  const keycapPart = isShortShortcut && match ? match[2] : null;
  const isMultiLine = !keycapPart && labelPart.length > 42;
  return (
    <Tooltip
      placement={placement}
      offset={6}
      delay={300}
      class={
        isMultiLine
          ? `max-w-[260px] border border-border bg-tooltip px-2.5 py-2 rounded-lg ${SQUIRCLE} shadow-[0_6px_18px_rgba(0,0,0,0.22)]`
          : `max-w-[260px] flex-row items-center gap-2 border border-border bg-tooltip px-2.5 py-1.5 rounded-lg ${SQUIRCLE} shadow-[0_4px_14px_rgba(0,0,0,0.22)]`
      }
    >
      <Text
        class={
          isMultiLine
            ? "text-(--type-caption-size)/(--type-caption-leading) text-tooltip-foreground line-clamp-3"
            : "min-w-0 shrink text-(--type-caption-size)/(--type-caption-leading) text-tooltip-foreground line-clamp-1"
        }
      >
        {labelPart}
      </Text>
      <If when={Boolean(keycapPart)}>
        <Text
          class="shrink-0 text-(--type-caption-size)/(--type-caption-leading) text-tooltip-muted line-clamp-1"
        >
          {keycapPart ?? ""}
        </Text>
      </If>
    </Tooltip>
  );
}

export function skillTooltip(
  name: string,
  description: string | undefined,
  placement: "top" | "bottom" | "right" = "top",
) {
  const desc = description?.trim();
  return (
    <Tooltip
      placement={placement}
      offset={6}
      delay={300}
      class={`max-w-[260px] gap-0.5 border border-border bg-tooltip px-2.5 py-2 rounded-lg ${SQUIRCLE} shadow-[0_6px_18px_rgba(0,0,0,0.22)]`}
    >
      <Text class="text-(--type-caption-size)/(--type-caption-leading) font-medium text-tooltip-foreground line-clamp-1">
        {`$${name}`}
      </Text>
      <If when={Boolean(desc)}>
        <Text class="text-(--type-caption-size)/(--type-caption-leading) text-tooltip-muted line-clamp-3">
          {desc ?? ""}
        </Text>
      </If>
    </Tooltip>
  );
}

export function UiPopover(props: PopoverProps) {
  return (
    <Popover
      {...props}
      offset={props.offset ?? 6}
      popupStyle={[glassStyle(), props.popupStyle]}
    />
  );
}

export function UiSelect(props: SelectProps) {
  return (
    <Select
      {...props}
      itemClass={`text-(--type-control-size)/(--type-control-leading) ${props.itemClass ?? ""}`}
      placement={props.placement ?? "bottom"}
      popupStyle={[glassStyle(), props.popupStyle]}
      cover={false}
      offset={6}
      margin={10}
    />
  );
}

export function UiButton(props: {
  label?: string;
  icon?: IconName;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  active?: boolean;
  tooltip?: string;
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
}) {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";

  const variantClass = () => {
    switch (variant()) {
      case "primary":
        return "bg-accent active:opacity-85";
      case "destructive":
        return "border border-destructive bg-transparent hover:bg-destructive/10 active:opacity-80";
      case "ghost":
        return "bg-transparent hover:bg-field selected:bg-selection-row";
      case "secondary":
        return "bg-card border border-border hover:bg-field selected:bg-selection-row active:opacity-85";
    }
  };

  const textClass = () => {
    switch (variant()) {
      case "primary":
        return "text-accent-foreground";
      case "destructive":
        return "text-destructive";
      case "ghost":
      case "secondary":
        return "text-foreground";
    }
  };

  const iconTone = (): IconTone => {
    switch (variant()) {
      case "primary":
        return "accent-foreground";
      case "destructive":
        return "destructive";
      case "ghost":
      case "secondary":
        return props.active ? "foreground" : "icon";
    }
  };

  const sizeClass = () => {
    switch (size()) {
      case "icon":
        return "size-7";
      case "sm":
        return "h-6 px-2 gap-1.5";
      case "md":
        return "h-7 px-2.5 gap-1.5";
    }
  };

  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      selected={props.active}
      onPress={props.onPress}
      accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.tooltip}
      tooltip={toolTooltip(props.tooltip)}
      class={`shrink-0 flex-row items-center justify-center transition-transform duration-150 active:scale-[0.97] disabled:opacity-40 ${sizeClass()} ${variantClass()} ${props.class ?? ""} rounded-md ${SQUIRCLE}`}
    >
      <If when={Boolean(props.icon)}>
        <UiIcon name={props.icon ?? "Sparkles"} size={13} tone={iconTone()} />
      </If>
      <If when={Boolean(props.label)}>
        <Text
          class={`${textClass()} text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token(variant() === "primary" ? "weight-emphasis" : "weight-regular")}]`}
        >
          {props.label ?? ""}
        </Text>
      </If>
    </Button>
  );
}

export function UiIconButton(props: {
  icon: IconName;
  onPress: () => void;
  tooltip?: string;
  tooltipPlacement?: "top" | "bottom" | "right";
  accessibilityLabel?: string;
  variant?: ButtonVariant;
  active?: boolean;
  disabled?: boolean;
  size?: number;
  testID?: string;
  class?: string;
  onMouseEnter?: (e: MouseEvent) => void;
  onMouseLeave?: () => void;
}) {
  const variant = () => props.variant ?? "ghost";
  const variantClass = () => {
    switch (variant()) {
      case "primary":
        return "bg-accent active:opacity-85";
      case "destructive":
        return "bg-transparent hover:bg-destructive/10 active:opacity-80";
      case "secondary":
        return props.active
          ? "bg-selection-row border border-border active:opacity-85"
          : "bg-card border border-border hover:bg-field active:opacity-85";
      case "ghost":
        return "hover:bg-field active:bg-selection-row";
    }
  };

  const iconTone = (): IconTone => {
    if (variant() === "primary") return "accent-foreground";
    if (variant() === "destructive") return "destructive";
    return props.active ? "foreground" : "icon";
  };

  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      accessibilityLabel={props.accessibilityLabel ?? props.tooltip ?? props.icon}
      tooltip={toolTooltip(props.tooltip, props.tooltipPlacement)}
      class={`size-7 shrink-0 items-center justify-center transition-transform duration-150 active:scale-[0.97] disabled:opacity-40 ${variantClass()} ${props.class ?? ""} rounded-md ${SQUIRCLE}`}
      classList={
        variant() === "ghost"
          ? {
              "bg-selection-row": Boolean(props.active),
              "bg-transparent": !props.active,
            }
          : undefined
      }
    >
      <UiIcon name={props.icon} size={props.size ?? 13.5} tone={iconTone()} />
    </Button>
  );
}

export function UiConfirmDelete(props: {
  accessibilityLabel: string;
  confirmLabel?: string;
  tooltip?: string;
  size?: number;
  compact?: boolean;
  disabled?: boolean;
  testID?: string;
  confirmTestID?: string;
  onArmedChange?: (armed: boolean) => void;
  onConfirm: () => void;
}) {
  const armed = signal(false);
  let disarmTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (disarmTimer !== undefined) clearTimeout(disarmTimer);
    disarmTimer = undefined;
  };
  const setArmed = (next: boolean) => {
    clearTimer();
    armed.set(next);
    props.onArmedChange?.(next);
    if (next) {
      disarmTimer = setTimeout(() => {
        disarmTimer = undefined;
        armed.set(false);
        props.onArmedChange?.(false);
      }, 5000);
    }
  };
  cleanup(clearTimer);

  const btnSize = () => (props.compact ? "size-5" : "size-6");
  const iconSize = () => props.size ?? (props.compact ? 11 : 12.5);

  return (
    <If
      when={armed()}
      else={
        <Button
          testID={props.testID}
          disabled={props.disabled}
          accessibilityLabel={props.accessibilityLabel}
          tooltip={toolTooltip(props.tooltip ?? "Delete")}
          onPress={() => { if (!props.disabled) setArmed(true); }}
          class={`${btnSize()} shrink-0 items-center justify-center rounded-md hover:bg-destructive/10 active:scale-[0.96] disabled:opacity-40 transition-transform duration-150`}
        >
          <UiIcon name="Trash2" size={iconSize()} tone="icon-muted" />
        </Button>
      }
    >
      <View class="shrink-0 flex-row items-center gap-1">
        <Button
          testID={props.confirmTestID}
          accessibilityLabel={`Confirm ${props.accessibilityLabel}`}
          onPress={() => { setArmed(false); props.onConfirm(); }}
          class={`${props.compact ? "h-5 px-1.5" : "h-6 px-2"} shrink-0 items-center justify-center rounded-md ${SQUIRCLE} bg-destructive active:opacity-85 active:scale-[0.97] transition-transform duration-150`}
        >
          <Text class="text-destructive-foreground text-(--type-caption-size)/(--type-caption-leading) font-medium line-clamp-1">
            {props.confirmLabel ?? "Delete"}
          </Text>
        </Button>
        <Button
          accessibilityLabel={`Cancel ${props.accessibilityLabel}`}
          tooltip={toolTooltip("Cancel")}
          onPress={() => setArmed(false)}
          class={`${btnSize()} shrink-0 items-center justify-center rounded-md hover:bg-field active:scale-[0.96] transition-transform duration-150`}
        >
          <UiIcon name="X" size={11} tone="icon-muted" />
        </Button>
      </View>
    </If>
  );
}

export function UiDivider(props: { vertical?: boolean; class?: string }) {
  return (
    <View
      class={`${props.vertical ? "mx-1 h-4 w-px" : "my-1 h-px w-full"} shrink-0 bg-hairline ${props.class ?? ""}`}
    />
  );
}

export function UiInput(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  icon?: IconName;
  accessibilityLabel?: string;
  borderless?: boolean;
  class?: string;
}) {
  return (
    <View
      class={`h-7 flex-row items-center gap-1.5 bg-field px-2.5 ${props.borderless ? "border border-transparent focus-within:border-ring" : "border border-hairline focus-within:border-ring"} ${props.class ?? ""} rounded-md ${SQUIRCLE}`}
    >
      <If when={Boolean(props.icon)}>
        <UiIcon name={props.icon ?? "Search"} size={12.5} tone="icon-muted" />
      </If>
      <Input
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={props.onSubmit}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        class="flex-1 bg-transparent text-foreground text-(--type-control-size)/(--type-control-leading)"
      />
    </View>
  );
}

export function UiSectionTitle(props: {
  title: string;
  meta?: string;
  class?: string;
}) {
  return (
    <View
      class={`flex-row items-center justify-between gap-2 py-1 ${props.class ?? ""}`}
    >
      <Text
        class={`text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
      >
        {props.title}
      </Text>
      <If when={Boolean(props.meta)}>
        <Text
          class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
        >
          {props.meta ?? ""}
        </Text>
      </If>
    </View>
  );
}

export function UiSegmented<T extends string>(props: {
  options: Array<{ id: T; label: string; testID?: string }>;
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  compact?: boolean;
  dense?: boolean;
  testID?: string;
  class?: string;
}) {
  return (
    <View
      testID={props.testID}
      class={`shrink-0 flex-row items-center gap-0.5 bg-field p-0.5 ${props.class ?? ""} rounded-[7px] ${SQUIRCLE}`}
    >
      <Each of={props.options} key={(opt) => opt.id}>
        {(opt) => {
          const isSelected = () => props.value === opt().id;
          return (
            <Button
              testID={opt().testID}
              disabled={props.disabled}
              onPress={() => props.onChange(opt().id)}
              class={`${props.compact ? "h-6 px-2.5" : "h-6 flex-1 px-1"} items-center justify-center rounded-md ${SQUIRCLE} active:scale-[0.97]`}
              classList={{
                "bg-selection-row": isSelected(),
                "bg-transparent hover:bg-muted/60": !isSelected(),
              }}
            >
              <Text
                class={`${props.dense ? "text-(--type-caption-size)/(--type-caption-leading)" : "text-(--type-control-size)/(--type-control-leading)"} line-clamp-1 font-[${token(isSelected() ? "weight-emphasis" : "weight-regular")}]`}
                classList={{ "text-foreground": isSelected(), "text-muted-foreground": !isSelected() }}
              >
                {opt().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

export function UiPropRow(props: {
  label: string;
  scrub?: {
    value: number;
    min?: number;
    max?: number;
    disabled?: boolean;
    onChange: (v: number) => void;
  };
  trailing?: JSX.Element;
  children?: JSX.Element;
}) {
  const scrubbing = signal(false);
  let scrubStart: { x: number; startValue: number; lastEmitted: number } | null =
    null;

  const clampVal = (v: number): number => {
    let next = Math.round(v);
    if (props.scrub?.min !== undefined) next = Math.max(props.scrub.min, next);
    if (props.scrub?.max !== undefined) next = Math.min(props.scrub.max, next);
    return next;
  };

  const handleScrubMove = (e: {
    pageX: number;
    modifiers: { shift: boolean };
  }) => {
    if (!scrubStart || !props.scrub || props.scrub.disabled) return;
    const dx = e.pageX - scrubStart.x;
    const mult = e.modifiers.shift ? 10 : 1;
    const next = clampVal(scrubStart.startValue + Math.round(dx / 2) * mult);
    if (next !== scrubStart.lastEmitted) {
      scrubStart.lastEmitted = next;
      props.scrub.onChange(next);
    }
  };

  const endScrub = () => {
    if (!scrubStart) return;
    scrubStart = null;
    scrubbing.set(false);
  };

  return (
    <View
      class="flex-row items-center gap-2 min-h-7"
    >
      <View
        class="shrink-0 flex-row items-center w-20.5"
        style={{ cursor: props.scrub && !props.scrub.disabled ? "ew-resize" : "default" }}
        onStartShouldSetResponder={() => Boolean(props.scrub && !props.scrub.disabled)}
        onResponderTerminationRequest={() => false}
        onResponderGrant={(e) => {
          if (!props.scrub || props.scrub.disabled) return;
          scrubStart = {
            x: e.pageX,
            startValue: props.scrub.value,
            lastEmitted: props.scrub.value,
          };
          scrubbing.set(true);
        }}
        onResponderMove={handleScrubMove}
        onResponderRelease={endScrub}
        onResponderTerminate={endScrub}
      >
        <Text
          class="text-(--type-caption-size)/(--type-caption-leading) line-clamp-1"
          classList={{
            "text-accent": scrubbing(),
            "text-muted-foreground": !scrubbing(),
          }}
        >
          {props.label}
        </Text>
      </View>
      <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
        {props.children}
        {props.trailing}
      </View>
    </View>
  );
}

export function UiPillField(props: {
  value: string;
  unit?: string;
  readonly?: boolean;
  disabled?: boolean;
  placeholder?: string;
  accessibilityLabel?: string;
  leading?: JSX.Element;
  trailingText?: string | null;
  onChange: (val: string) => void;
  onSubmit?: () => void;
}) {
  return (
    <View
      class={`flex-1 h-7 flex-row items-center gap-1.5 bg-field px-2.5 border border-transparent focus-within:border-ring rounded-lg ${SQUIRCLE}`}
      classList={{ "opacity-50": Boolean(props.disabled) }}
    >
      {props.leading}
      <Input
        value={props.value}
        readonly={Boolean(props.readonly || props.disabled)}
        onChange={({ value }) => {
          if (!props.disabled) props.onChange(value);
        }}
        onSubmit={props.onSubmit}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        class="flex-1 min-w-0 bg-transparent text-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums"
      />
      <If when={Boolean(props.trailingText)}>
        <Text
          class="shrink-0 text-muted-foreground text-[11px]/[14px] line-clamp-1"
        >
          {props.trailingText ?? ""}
        </Text>
      </If>
      <If when={Boolean(props.unit)}>
        <Text
          class="shrink-0 text-muted-foreground text-[11px]/[14px] line-clamp-1"
        >
          {props.unit ?? ""}
        </Text>
      </If>
    </View>
  );
}

export function UiCard(props: { children?: JSX.Element; class?: string; glass?: boolean }) {
  return (
    <View
      style={props.glass === false ? undefined : { ...glassStyle(), borderColor: undefined }}
      class={`border ${props.glass === false ? "bg-card" : ""} p-3 ${props.class ?? ""} rounded-lg ${SQUIRCLE}`}
    >
      {props.children}
    </View>
  );
}

export { HarnessBadgeIcon, HarnessIcon, type IconName, type IconTone, UiIcon } from "./Icons";
export {
  basenamePath,
  dirnamePath,
  formatShortcut,
  isDesktopOs,
  isLinuxOs,
  isMacOs,
  isPrimaryModifier,
  CONTINUOUS_CURVE,
  continuousCurve,
  isWindowsOs,
  SQUIRCLE,
  squircleClass,
  type ModifierFlagsLike,
} from "./platform";
