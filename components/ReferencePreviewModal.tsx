import { Image, Text, token, View } from "nsh";
import { activeReferencePreview, closeReferencePreview } from "../store";
import { UiButton, UiIcon, UiIconButton, SQUIRCLE } from "../ui";

export function ReferencePreviewModal(props: { open: boolean }) {
  return (
    <If when={props.open ? activeReferencePreview() : null}>
      {(item) => (
        <View testID="reference-preview-modal" class="absolute inset-0 z-50">
          <View testID="reference-preview-backdrop" class="absolute inset-0" style={{ backgroundColor: "rgba(0, 0, 0, 0.72)" }} onPressDown={closeReferencePreview} />
          <View class={`absolute top-8 right-12 bottom-8 left-12 flex-col overflow-hidden rounded-2xl ${SQUIRCLE} border border-border bg-popover shadow-[0_20px_60px_rgba(0,0,0,0.28)]`}>
            <View class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-b border-hairline px-4">
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <UiIcon name="Image" size={14} tone="icon-muted" />
                <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}>
                  {item().app ? `${item().app} · ${item().title}` : item().title}
                </Text>
                <If when={Boolean(item().platform)}>
                  <View class="shrink-0 rounded px-1.5 py-0.5 bg-field border border-hairline">
                    <Text class="text-muted-foreground text-[10px] leading-[12px]">{item().platform ?? ""}</Text>
                  </View>
                </If>
              </View>
              <View class="flex-row items-center gap-1.5 shrink-0">
                <If when={Boolean(item().onAttachPrompt)}>
                  <UiButton label="Prompt" icon="Plus" size="sm" variant="secondary" onPress={() => { item().onAttachPrompt?.(); closeReferencePreview(); }} />
                </If>
                <If when={Boolean(item().onPinToCanvas)}>
                  <UiButton label="Add to Canvas" icon="Frame" size="sm" variant="primary" onPress={() => { item().onPinToCanvas?.(); closeReferencePreview(); }} />
                </If>
                <UiIconButton icon="X" size={14} accessibilityLabel="Close preview" tooltip="Close (Esc)" onPress={closeReferencePreview} />
              </View>
            </View>
            <View testID="reference-preview-image-wrap" class="flex-1 min-h-0 bg-canvas p-4">
              <Image src={item().src} class="flex-1 w-full h-full object-contain" />
            </View>
          </View>
        </View>
      )}
    </If>
  );
}
