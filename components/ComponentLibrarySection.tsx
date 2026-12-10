import { cleanup, computed, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { setUiInputFocused } from "../store";
import {
  componentsForProject,
  deleteProjectComponent,
  insertProjectComponent,
  saveElementAsComponent,
} from "../store/workspace-extras";
import { UiButton, UiConfirmDelete, UiIcon, UiIconButton, SQUIRCLE } from "../ui";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";

export function ComponentLibrarySection(props: {
  slug: string;
  activeFrameFile: string | null;
  disabled?: boolean;
}) {
  const collapsed = signal(false);
  const items = computed(() => componentsForProject(props.slug));
  const toggle = () => collapsed.update((v) => !v);

  return (
    <View testID="component-library-section" class="mt-1 gap-0.5">
      <View class="h-6 flex-row items-center justify-between px-1.5">
        <Button accessibilityLabel={collapsed() ? "Expand components" : "Collapse components"} onPress={toggle} class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <Text class={`text-muted-foreground ${CTRL}`}>Components</Text>
          <Text class={`rounded bg-field px-1.5 text-muted-foreground ${CAP} line-clamp-1 tabular-nums`}>{String(items().length)}</Text>
        </Button>
        <UiIconButton
          icon={collapsed() ? "ChevronRight" : "ChevronDown"} size={11}
          accessibilityLabel={collapsed() ? "Expand components list" : "Collapse components list"}
          tooltip={collapsed() ? "Expand components" : "Collapse components"}
          onPress={toggle} class="size-5"
        />
      </View>

      <If when={!collapsed()}>
        <If
          when={items().length > 0}
          else={<Text class={`px-1.5 py-1 text-muted-foreground ${CAP} line-clamp-2`}>Select any element and save it as a reusable component.</Text>}
        >
          <Each of={items()} key={(item) => item.id}>
            {(item) => (
              <View testID={`component-row-${item().id}`} class={`h-7 flex-row items-center gap-1.5 px-1.5 rounded-[5px] ${SQUIRCLE} hover:bg-field`}>
                <UiIcon name="Component" size={11.5} tone="icon-muted" />
                <Text class={`flex-1 min-w-0 text-foreground ${CTRL} line-clamp-1`}>{item().name}</Text>
                <View class="shrink-0 flex-row items-center gap-0.5">
                  <UiIconButton
                    testID={`component-insert-${item().id}`}
                    icon="Plus"
                    size={11.5}
                    accessibilityLabel={`Insert ${item().name}`}
                    tooltip="Insert into frame"
                    disabled={!props.activeFrameFile || Boolean(props.disabled)}
                    onPress={() => { if (props.activeFrameFile) insertProjectComponent(props.slug, props.activeFrameFile, item().id); }}
                    class="size-5"
                  />
                  <UiConfirmDelete
                    testID={`component-delete-${item().id}`}
                    confirmTestID={`component-confirm-delete-${item().id}`}
                    accessibilityLabel={`Delete ${item().name}`}
                    tooltip="Delete component"
                    compact
                    disabled={Boolean(props.disabled)}
                    onConfirm={() => { deleteProjectComponent(props.slug, item().id); }}
                  />
                </View>
              </View>
            )}
          </Each>
        </If>
      </If>
    </View>
  );
}

export function SaveComponentBar(props: {
  slug: string;
  frameFile: string;
  selector: string;
  disabled?: boolean;
  onClose: () => void;
}) {
  const draft = signal("");
  let inputFocused = false;

  const setFocused = (next: boolean) => {
    if (inputFocused === next) return;
    inputFocused = next;
    setUiInputFocused(next);
  };
  cleanup(() => setFocused(false));

  const closeForm = () => { setFocused(false); props.onClose(); };
  const submit = () => {
    if (props.disabled) return;
    const name = draft().trim();
    if (!name) return;
    if (saveElementAsComponent(props.slug, props.frameFile, props.selector, name).ok) closeForm();
  };

  return (
    <View testID="save-component-bar" class="flex-row items-center gap-1.5 border-b border-hairline px-3 py-2">
      <Input
        testID="save-component-name-input"
        autoFocus
        accessibilityLabel="Component name"
        placeholder="Component name"
        value={draft()}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={({ value }) => draft.set(value)}
        onSubmit={submit}
        class={`h-6 min-w-0 flex-1 rounded-md ${SQUIRCLE} border border-hairline bg-field px-2 text-foreground focus:border-ring ${CTRL}`}
      />
      <UiButton
        testID="confirm-save-component-btn"
        label="Save"
        size="sm"
        variant="primary"
        disabled={Boolean(props.disabled) || !draft().trim()}
        onPress={submit}
      />
      <UiIconButton
        icon="X"
        size={11}
        accessibilityLabel="Cancel saving component"
        tooltip="Cancel"
        onPress={closeForm}
        class="size-6"
      />
    </View>
  );
}
