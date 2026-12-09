import { Text, View } from "nsh";
import type { WorkspaceToast as WorkspaceToastState } from "../store/ui";
import { type IconName, type IconTone, UiIcon, UiIconButton } from "../ui";
import { glassStyle } from "../ui/glass";

type ToastTone = WorkspaceToastState["tone"];

function toastBadgeSpec(tone: ToastTone): {
  icon: IconName;
  iconTone: IconTone;
  badgeClass: string;
  strokeWidth: number;
} {
  if (tone === "error") {
    return {
      icon: "AlertTriangle",
      iconTone: "destructive",
      badgeClass: "bg-destructive/15",
      strokeWidth: 1.9,
    };
  }
  if (tone === "success") {
    return {
      icon: "Check",
      iconTone: "live",
      badgeClass: "bg-live/15",
      strokeWidth: 2.2,
    };
  }
  return {
    icon: "Info",
    iconTone: "icon",
    badgeClass: "bg-field border border-hairline",
    strokeWidth: 1.8,
  };
}

export function WorkspaceToastBanner(props: {
  toast: WorkspaceToastState;
  leftInset?: number;
  rightInset?: number;
  onDismiss: () => void;
}) {
  const spec = () => toastBadgeSpec(props.toast.tone);
  const isError = () => props.toast.tone === "error";

  return (
    <View
      class="absolute top-13 z-55 items-center"
      style={{
        left: (props.leftInset ?? 0) + 16,
        right: (props.rightInset ?? 0) + 16,
        pointerEvents: "box-none",
      }}
    >
      <View
        testID="workspace-toast"
        class="min-w-[220px] max-w-[440px] flex-row items-start gap-2.5 border py-2 pl-2.5 pr-2 rounded-[10px] corner-squircle shadow-md"
        classList={{ "border-destructive/40": isError() }}
        style={isError() ? { ...glassStyle(), borderColor: undefined } : glassStyle()}
      >
        <View
          testID="workspace-toast-icon"
          class={`size-5 shrink-0 rounded-md corner-squircle items-center justify-center ${spec().badgeClass}`}
        >
          <UiIcon
            name={spec().icon}
            tone={spec().iconTone}
            size={11.5}
            strokeWidth={spec().strokeWidth}
          />
        </View>
        <Text
          testID="workspace-toast-message"
          accessibilityLiveRegion="polite"
          class="min-w-0 shrink text-foreground text-(--type-control-size)/[20px] line-clamp-3"
        >
          {props.toast.message}
        </Text>
        <UiIconButton
          icon="X"
          size={11}
          class="size-5 shrink-0 rounded-md corner-squircle"
          accessibilityLabel="Dismiss notification"
          onPress={props.onDismiss}
        />
      </View>
    </View>
  );
}
